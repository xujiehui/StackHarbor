package main

import (
	"crypto/rand"
	"encoding/hex"
	"runtime"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Windows SDK constants missing from x/sys/windows. See the linked SDK
// declarations in README; do not substitute a regular restricted token.
const (
	attributeSecurityCapabilities = 0x00020009
	attributePackagePolicy        = 0x0002000f
	attributeJobList              = 0x0002000d
	packagePolicyOptOut           = 0x00000001
	tokenIsAppContainer           = 29
	tokenCapabilities             = 30
	tokenAppContainerSID          = 31
	tokenIsLPAC                   = 46
)

type securityCapabilities struct {
	AppContainerSID *windows.SID
	Capabilities    *windows.SIDAndAttributes
	CapabilityCount uint32
	Reserved        uint32
}

type appContainerProfile struct {
	Name *uint16
	SID  *windows.SID
}

var (
	userEnvironmentDLL = windows.NewLazySystemDLL("userenv.dll")
	createProfileAPI   = userEnvironmentDLL.NewProc("CreateAppContainerProfile")
	deleteProfileAPI   = userEnvironmentDLL.NewProc("DeleteAppContainerProfile")
	processInJobAPI    = windows.NewLazySystemDLL("kernel32.dll").NewProc("IsProcessInJob")
)

func createProfile() (*appContainerProfile, error) {
	if createProfileAPI.Find() != nil || deleteProfileAPI.Find() != nil || processInJobAPI.Find() != nil {
		return nil, unsafePath()
	}
	randomName := make([]byte, 20)
	if _, err := rand.Read(randomName); err != nil {
		return nil, unsafePath()
	}
	name, err := windows.UTF16PtrFromString("stackharbor-" + hex.EncodeToString(randomName))
	if err != nil {
		return nil, unsafePath()
	}
	profile := &appContainerProfile{Name: name}
	result, _, _ := createProfileAPI.Call(uintptr(unsafe.Pointer(name)), uintptr(unsafe.Pointer(name)), uintptr(unsafe.Pointer(name)), 0, 0, uintptr(unsafe.Pointer(&profile.SID)))
	runtime.KeepAlive(name)
	if result != 0 || profile.SID == nil || !profile.SID.IsValid() {
		return nil, unsafePath()
	}
	return profile, nil
}

func (profile *appContainerProfile) close() error {
	result, _, _ := deleteProfileAPI.Call(uintptr(unsafe.Pointer(profile.Name)))
	runtime.KeepAlive(profile.Name)
	freeError := windows.FreeSid(profile.SID)
	if result != 0 || freeError != nil {
		return unsafePath()
	}
	return nil
}

func runSandbox(request runRequest) (status int, failure error) {
	// Never elevate the helper or use an already elevated caller as a broker.
	elevation, err := queryTokenFlag(windows.GetCurrentProcessToken(), windows.TokenElevation)
	if err != nil || elevation != 0 {
		return 1, unsafePath()
	}
	receipt, err := prepareACLReceipt(request)
	if err != nil {
		return 1, err
	}
	defer receipt.close()
	status, failure = runIsolatedSandbox(request, receipt)
	if failure != nil {
		return status, failure
	}
	// The inner function's named-return defers have already drained the job,
	// restored ACLs, and deleted the profile. CLI exit codes do not gate receipts.
	if err := receipt.publish(); err != nil {
		return 1, err
	}
	return status, nil
}

func runIsolatedSandbox(request runRequest, receipt *pendingACLReceipt) (status int, failure error) {
	profile, err := createProfile()
	if err != nil {
		return 1, err
	}
	defer func() {
		if err := profile.close(); err != nil {
			failure = err
		} else if receipt != nil {
			receipt.ProfileDeleted = true
		}
	}()
	files, err := newSandboxFiles(profile.SID)
	if err != nil {
		return 1, err
	}
	defer func() {
		receipt.noteACLChanges(files)
		if err := files.cleanup(); err != nil {
			failure = err
		} else if receipt != nil {
			receipt.ACLRestored = true
		}
	}()
	if err := files.configure(request); err != nil {
		return 1, err
	}
	for _, path := range request.ReadPaths {
		if err := files.addPath(path, readAccess, 0, false); err != nil {
			return 1, err
		}
	}
	for _, path := range request.WritePaths {
		if err := files.addPath(path, writeAccess, 0, false); err != nil {
			return 1, err
		}
	}
	for _, path := range request.DenyReadPaths {
		if err := files.addPath(path, 0, denyAccess, true); err != nil {
			return 1, err
		}
	}
	executable, err := pinNativeExecutable(request.Command)
	if err != nil {
		return 1, err
	}
	defer executable.close()
	currentDirectory, err := pinPath(request.Cwd, true, windows.FILE_GENERIC_READ|windows.FILE_GENERIC_EXECUTE, pinnedShare, false, nil)
	if err != nil {
		return 1, classifyFileError(err)
	}
	defer currentDirectory.close()
	for _, required := range []*pinnedObject{executable.leaf(), currentDirectory.leaf()} {
		entry, present := files.ByIdentity[objectIdentity(required)]
		if !present || entry.Allow == 0 || entry.Deny != 0 {
			return 1, unsafePath()
		}
	}
	if err := files.grant(); err != nil {
		return 1, err
	}

	job, err := createKillJob()
	if err != nil {
		return 1, err
	}
	defer windows.CloseHandle(job)
	process, err := createSuspended(request, profile.SID, job)
	if err != nil {
		return 1, err
	}
	defer windows.CloseHandle(process.Process)
	defer windows.CloseHandle(process.Thread)
	defer func() {
		if err := terminateAndDrainJob(job); err != nil {
			failure = err
		} else if receipt != nil {
			receipt.JobDrained = true
		}
	}()
	if err := verifyJob(process.Process, job); err != nil {
		return 1, err
	}
	var token windows.Token
	if err := windows.OpenProcessToken(process.Process, windows.TOKEN_QUERY|windows.TOKEN_DUPLICATE, &token); err != nil {
		return 1, unsafePath()
	}
	defer token.Close()
	if err := verifySandboxToken(token, profile.SID, request.Network); err != nil {
		return 1, err
	}
	if err := probeSandbox(token, files, executable.leaf(), currentDirectory.leaf(), receipt); err != nil {
		return 1, err
	}
	if receipt != nil {
		receipt.Verified = true
	}
	previousCount, err := windows.ResumeThread(process.Thread)
	if err != nil || previousCount != 1 {
		return 1, unsafePath()
	}
	waitStatus, err := windows.WaitForSingleObject(process.Process, windows.INFINITE)
	if err != nil || waitStatus != windows.WAIT_OBJECT_0 {
		return 1, unsafePath()
	}
	var exitCode uint32
	if err := windows.GetExitCodeProcess(process.Process, &exitCode); err != nil {
		return 1, unsafePath()
	}
	return int(exitCode), nil
}

func createKillJob() (windows.Handle, error) {
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return 0, unsafePath()
	}
	limits := windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION{}
	limits.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	if _, err := windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&limits)), uint32(unsafe.Sizeof(limits))); err != nil {
		windows.CloseHandle(job)
		return 0, unsafePath()
	}
	return job, nil
}

func verifyJob(process, job windows.Handle) error {
	var member int32
	result, _, _ := processInJobAPI.Call(uintptr(process), uintptr(job), uintptr(unsafe.Pointer(&member)))
	if result == 0 || member != 1 {
		return unsafePath()
	}
	var limits windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	if err := windows.QueryInformationJobObject(job, windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&limits)), uint32(unsafe.Sizeof(limits)), nil); err != nil {
		return unsafePath()
	}
	if limits.BasicLimitInformation.LimitFlags != windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE {
		return unsafePath()
	}
	return nil
}

type jobAccounting struct {
	TotalUserTime             int64
	TotalKernelTime           int64
	ThisPeriodTotalUserTime   int64
	ThisPeriodTotalKernelTime int64
	TotalPageFaultCount       uint32
	TotalProcesses            uint32
	ActiveProcesses           uint32
	TotalTerminatedProcesses  uint32
}

func terminateAndDrainJob(job windows.Handle) error {
	if err := windows.TerminateJobObject(job, 1); err != nil {
		return unsafePath()
	}
	deadline := time.Now().Add(30 * time.Second)
	for {
		var accounting jobAccounting
		if err := windows.QueryInformationJobObject(job, windows.JobObjectBasicAccountingInformation,
			uintptr(unsafe.Pointer(&accounting)), uint32(unsafe.Sizeof(accounting)), nil); err != nil {
			return unsafePath()
		}
		if accounting.ActiveProcesses == 0 {
			return nil
		}
		if time.Now().After(deadline) {
			return busy()
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func createSuspended(request runRequest, sid *windows.SID, job windows.Handle) (*windows.ProcessInformation, error) {
	attributes, err := windows.NewProcThreadAttributeList(4)
	if err != nil {
		return nil, unsafePath()
	}
	defer attributes.Delete()
	capabilities := securityCapabilities{AppContainerSID: sid}
	var networkCapability windows.SIDAndAttributes
	if request.Network {
		internet, err := windows.CreateWellKnownSid(windows.WinCapabilityInternetClientSid)
		if err != nil {
			return nil, unsafePath()
		}
		networkCapability = windows.SIDAndAttributes{Sid: internet, Attributes: windows.SE_GROUP_ENABLED}
		capabilities.Capabilities = &networkCapability
		capabilities.CapabilityCount = 1
	}
	optOut := uint32(packagePolicyOptOut)
	jobs := []windows.Handle{job}
	standardHandles, err := duplicateStandardHandles()
	if err != nil {
		return nil, err
	}
	defer func() {
		for _, handle := range standardHandles {
			windows.CloseHandle(handle)
		}
	}()
	if attributes.Update(attributeSecurityCapabilities, unsafe.Pointer(&capabilities), unsafe.Sizeof(capabilities)) != nil ||
		attributes.Update(attributePackagePolicy, unsafe.Pointer(&optOut), unsafe.Sizeof(optOut)) != nil ||
		attributes.Update(attributeJobList, unsafe.Pointer(&jobs[0]), uintptr(len(jobs))*unsafe.Sizeof(jobs[0])) != nil ||
		attributes.Update(windows.PROC_THREAD_ATTRIBUTE_HANDLE_LIST, unsafe.Pointer(&standardHandles[0]), uintptr(len(standardHandles))*unsafe.Sizeof(standardHandles[0])) != nil {
		return nil, unsafePath()
	}
	startup := windows.StartupInfoEx{ProcThreadAttributeList: attributes.List()}
	startup.Cb = uint32(unsafe.Sizeof(startup))
	startup.Flags = windows.STARTF_USESTDHANDLES
	startup.StdInput, startup.StdOutput, startup.StdErr = standardHandles[0], standardHandles[1], standardHandles[2]
	application, err := windows.UTF16PtrFromString(request.Command)
	if err != nil {
		return nil, unsafePath()
	}
	commandLine, err := windows.UTF16PtrFromString(windows.ComposeCommandLine(append([]string{request.Command}, request.Args...)))
	if err != nil {
		return nil, unsafePath()
	}
	currentDirectory, err := windows.UTF16PtrFromString(request.Cwd)
	if err != nil {
		return nil, unsafePath()
	}
	process := &windows.ProcessInformation{}
	err = windows.CreateProcess(application, commandLine, nil, nil, true,
		windows.CREATE_SUSPENDED|windows.EXTENDED_STARTUPINFO_PRESENT|windows.CREATE_UNICODE_ENVIRONMENT,
		nil, currentDirectory, &startup.StartupInfo, process)
	runtime.KeepAlive(capabilities)
	runtime.KeepAlive(networkCapability)
	runtime.KeepAlive(standardHandles)
	runtime.KeepAlive(jobs)
	runtime.KeepAlive(optOut)
	if err != nil {
		return nil, unsafePath()
	}
	return process, nil
}

func duplicateStandardHandles() ([]windows.Handle, error) {
	identifiers := []uint32{windows.STD_INPUT_HANDLE, windows.STD_OUTPUT_HANDLE, windows.STD_ERROR_HANDLE}
	duplicates := make([]windows.Handle, 0, 3)
	for _, identifier := range identifiers {
		handle, err := windows.GetStdHandle(identifier)
		if err == nil && handle != 0 && handle != windows.InvalidHandle {
			var fileType uint32
			fileType, err = windows.GetFileType(handle)
			if fileType != windows.FILE_TYPE_PIPE && fileType != windows.FILE_TYPE_CHAR && fileType != windows.FILE_TYPE_DISK {
				err = unsafePath()
			}
		} else {
			err = unsafePath()
		}
		var duplicate windows.Handle
		if err == nil {
			err = windows.DuplicateHandle(windows.CurrentProcess(), handle, windows.CurrentProcess(), &duplicate, 0, true, windows.DUPLICATE_SAME_ACCESS)
		}
		if err != nil {
			for _, previous := range duplicates {
				windows.CloseHandle(previous)
			}
			return nil, unsafePath()
		}
		duplicates = append(duplicates, duplicate)
	}
	return duplicates, nil
}
