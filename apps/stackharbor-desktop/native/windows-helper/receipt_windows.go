package main

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"runtime"
	"strconv"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

// FILE_BASIC_INFO uses signed LARGE_INTEGER fields. ChangeTime is not the
// CreationTime exposed by the older BY_HANDLE_FILE_INFORMATION structure.
type fileBasicInformation struct {
	CreationTime   int64
	LastAccessTime int64
	LastWriteTime  int64
	ChangeTime     int64
	FileAttributes uint32
}

type receiptMetadata struct {
	Identity windows.ByHandleFileInformation
	Basic    fileBasicInformation
	Size     int64
	ACLHash  string
}

type receiptInputSnapshot struct {
	Path     string
	Pins     *pinnedPath
	Metadata receiptMetadata
	State    aclReceiptState
	ReadOnly bool
}

type pendingACLReceipt struct {
	Request               runRequest
	Parent                *pinnedPath
	User                  *windows.SID
	Before                []*receiptInputSnapshot
	After                 []*receiptInputSnapshot
	ChangedIdentities     map[[3]uint32]bool
	LockedInputIdentities map[[3]uint32]bool
	Verified              bool
	JobDrained            bool
	ACLRestored           bool
	ProfileDeleted        bool
}

func prepareACLReceipt(request runRequest) (*pendingACLReceipt, error) {
	if request.ACLReceipt == nil {
		return nil, nil
	}
	if err := request.ACLReceipt.validate(request); err != nil {
		return nil, err
	}
	user, err := currentUserSID()
	if err != nil {
		return nil, err
	}
	parent, err := pinPath(receiptParentPath(request.ACLReceipt.Path), true,
		windows.FILE_GENERIC_READ|windows.FILE_GENERIC_WRITE, pinnedShare, false, nil)
	if err != nil {
		return nil, classifyFileError(err)
	}
	receipt := &pendingACLReceipt{Request: request, Parent: parent, User: user,
		ChangedIdentities: make(map[[3]uint32]bool), LockedInputIdentities: make(map[[3]uint32]bool)}
	if err := validatePrivate(parent.leaf(), user); err != nil {
		receipt.close()
		return nil, err
	}
	if err := receipt.requireMissingTarget(); err != nil {
		receipt.close()
		return nil, err
	}
	receipt.Before, err = captureReceiptInputs(request)
	if err != nil {
		receipt.close()
		return nil, err
	}
	for _, snapshot := range receipt.Before {
		receipt.LockedInputIdentities[objectIdentity(snapshot.Pins.leaf())] = true
	}
	return receipt, nil
}

func (receipt *pendingACLReceipt) close() {
	if receipt == nil {
		return
	}
	receipt.releaseBeforeLocks()
	for _, snapshot := range receipt.After {
		if snapshot.Pins != nil {
			snapshot.Pins.close()
			snapshot.Pins = nil
		}
	}
	if receipt.Parent != nil {
		receipt.Parent.close()
	}
}

func (receipt *pendingACLReceipt) releaseBeforeLocks() {
	if receipt == nil {
		return
	}
	for _, snapshot := range receipt.Before {
		if snapshot.Pins != nil {
			snapshot.Pins.close()
			snapshot.Pins = nil
		}
	}
	clear(receipt.LockedInputIdentities)
}

func (receipt *pendingACLReceipt) hasLockedInput(object *pinnedObject) bool {
	return receipt != nil && receipt.LockedInputIdentities[objectIdentity(object)]
}

func (receipt *pendingACLReceipt) noteACLChanges(files *sandboxFiles) {
	if receipt == nil {
		return
	}
	for _, entry := range files.Objects {
		if entry.Changed {
			receipt.ChangedIdentities[objectIdentity(entry.Object)] = true
		}
	}
}

func (receipt *pendingACLReceipt) requireMissingTarget() error {
	object, err := openRelative(receipt.Parent.leaf().Handle, "receipt.json", windows.READ_CONTROL,
		windows.FILE_SHARE_READ, windows.FILE_OPEN, false, nil, false)
	if err == nil {
		object.close()
		return unsafePath()
	}
	if !isMissing(err) {
		return classifyFileError(err)
	}
	return nil
}

func captureReceiptInputs(request runRequest) ([]*receiptInputSnapshot, error) {
	snapshots := make([]*receiptInputSnapshot, 0, len(request.ACLReceipt.Inputs))
	totalBytes := int64(0)
	for _, path := range request.ACLReceipt.Inputs {
		snapshot, err := captureReceiptInput(request, path, maximumReceiptTotalBytes-totalBytes)
		if err != nil {
			for _, previous := range snapshots {
				previous.Pins.close()
			}
			return nil, err
		}
		totalBytes += snapshot.State.Size
		snapshots = append(snapshots, snapshot)
	}
	return snapshots, nil
}

func captureReceiptInput(request runRequest, path string, remainingBytes int64) (*receiptInputSnapshot, error) {
	readOnly, err := receiptInputReadOnly(request, path)
	if err != nil {
		return nil, err
	}
	pins, err := pinPath(path, false, windows.FILE_GENERIC_READ|windows.READ_CONTROL, windows.FILE_SHARE_READ, false, nil)
	if err != nil {
		return nil, classifyFileError(err)
	}
	snapshot := &receiptInputSnapshot{Path: path, Pins: pins, ReadOnly: readOnly}
	metadata, err := readReceiptMetadata(pins.leaf())
	if err != nil || metadata.Size > remainingBytes || metadata.Size > maximumReceiptFileBytes {
		pins.close()
		if err != nil {
			return nil, err
		}
		return nil, unsafePath()
	}
	requirePointer := false
	for _, root := range request.WritePaths {
		if isWithinPath(path, root) {
			requirePointer = true
		}
	}
	contentHash, err := hashReceiptContents(pins.leaf(), metadata.Size, requirePointer)
	if err != nil {
		pins.close()
		return nil, err
	}
	confirmed, err := readReceiptMetadata(pins.leaf())
	if err != nil || !sameReceiptMetadata(metadata, confirmed, true) {
		pins.close()
		if err != nil {
			return nil, err
		}
		return nil, conflict()
	}
	snapshot.Metadata = metadata
	snapshot.State = aclReceiptState{
		ChangeTime:    strconv.FormatInt(metadata.Basic.ChangeTime, 10),
		LastWriteTime: strconv.FormatInt(metadata.Basic.LastWriteTime, 10),
		Size:          metadata.Size, ContentHash: contentHash, ACLHash: metadata.ACLHash,
	}
	return snapshot, nil
}

func readReceiptMetadata(object *pinnedObject) (receiptMetadata, error) {
	var metadata receiptMetadata
	if err := object.inspect(); err != nil {
		return metadata, err
	}
	metadata.Identity = object.Identity
	metadata.Size = int64(object.Identity.FileSizeHigh)<<32 | int64(object.Identity.FileSizeLow)
	if metadata.Size < 0 || metadata.Size > maximumReceiptFileBytes {
		return metadata, unsafePath()
	}
	if err := windows.GetFileInformationByHandleEx(object.Handle, windows.FileBasicInfo,
		(*byte)(unsafe.Pointer(&metadata.Basic)), uint32(unsafe.Sizeof(metadata.Basic))); err != nil ||
		metadata.Basic.ChangeTime < 0 || metadata.Basic.LastWriteTime < 0 {
		return metadata, unsafePath()
	}
	if err := rejectReceiptStreams(object.Handle, metadata.Size); err != nil {
		return metadata, err
	}
	var err error
	metadata.ACLHash, err = hashReceiptACL(object.Handle)
	return metadata, err
}

func sameReceiptMetadata(before, after receiptMetadata, includeChangeTime bool) bool {
	return sameFile(before.Identity, after.Identity) && before.Size == after.Size && before.ACLHash == after.ACLHash &&
		before.Basic.LastWriteTime == after.Basic.LastWriteTime && before.Basic.CreationTime == after.Basic.CreationTime &&
		before.Basic.FileAttributes == after.Basic.FileAttributes && (!includeChangeTime || before.Basic.ChangeTime == after.Basic.ChangeTime)
}

func rejectReceiptStreams(handle windows.Handle, size int64) error {
	buffer := make([]byte, 4096)
	if err := windows.GetFileInformationByHandleEx(handle, windows.FileStreamInfo, &buffer[0], uint32(len(buffer))); err != nil {
		return unsafePath()
	}
	const streamNameOffset = 24
	const defaultStream = "::$DATA"
	nameBytes := int(binary.LittleEndian.Uint32(buffer[4:]))
	if binary.LittleEndian.Uint32(buffer) != 0 || nameBytes != len(defaultStream)*2 ||
		int64(binary.LittleEndian.Uint64(buffer[8:])) != size {
		return unsafePath()
	}
	for index, character := range defaultStream {
		if binary.LittleEndian.Uint16(buffer[streamNameOffset+index*2:]) != uint16(character) {
			return unsafePath()
		}
	}
	return nil
}

func hashReceiptContents(object *pinnedObject, expectedSize int64, requirePointer bool) (string, error) {
	if _, err := windows.SetFilePointer(object.Handle, 0, nil, windows.FILE_BEGIN); err != nil {
		return "", unsafePath()
	}
	digest := sha256.New()
	buffer := make([]byte, 64*1024)
	var pointer []byte
	var total int64
	for {
		var read uint32
		err := windows.ReadFile(object.Handle, buffer, &read, nil)
		if errors.Is(err, windows.ERROR_HANDLE_EOF) {
			break
		}
		if err != nil || total+int64(read) > expectedSize {
			return "", unsafePath()
		}
		if read == 0 {
			break
		}
		total += int64(read)
		_, _ = digest.Write(buffer[:read])
		if requirePointer {
			if total > 32767 {
				return "", unsafePath()
			}
			pointer = append(pointer, buffer[:read]...)
		}
	}
	if total != expectedSize {
		return "", conflict()
	}
	if requirePointer {
		text := strings.TrimSuffix(strings.TrimSuffix(string(pointer), "\n"), "\r")
		if !strings.HasPrefix(text, "gitdir: ") || len(text) == len("gitdir: ") || strings.ContainsAny(text, "\x00\r\n") {
			return "", unsafePath()
		}
	}
	return hex.EncodeToString(digest.Sum(nil)), nil
}

func hashReceiptACL(handle windows.Handle) (string, error) {
	descriptor, err := windows.GetSecurityInfo(handle, windows.SE_FILE_OBJECT,
		windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		return "", unsafePath()
	}
	owner, _, err := descriptor.Owner()
	if err != nil || owner == nil || !owner.IsValid() {
		return "", unsafePath()
	}
	entries, revision, err := readACL(descriptor)
	if err != nil {
		return "", err
	}
	control, _, err := descriptor.Control()
	if err != nil {
		return "", unsafePath()
	}
	// Hash logical ACL bytes, not self-relative offsets, allocation slack, or
	// SECURITY_DESCRIPTOR pointer addresses. ACE order/flags remain significant.
	contents := append([]byte("StackHarbor.ACL.v1\x00"), byte(revision))
	contents = binary.LittleEndian.AppendUint16(contents, uint16(control&(windows.SE_DACL_PRESENT|windows.SE_DACL_PROTECTED)))
	contents = binary.LittleEndian.AppendUint32(contents, uint32(owner.Len()))
	contents = append(contents, sidBytes(owner)...)
	contents = binary.LittleEndian.AppendUint32(contents, uint32(len(entries)))
	for _, entry := range entries {
		contents = binary.LittleEndian.AppendUint32(contents, uint32(len(entry.Contents)))
		contents = append(contents, entry.Contents...)
	}
	runtime.KeepAlive(descriptor)
	digest := sha256.Sum256(contents)
	return hex.EncodeToString(digest[:]), nil
}

func (receipt *pendingACLReceipt) probeInputPolicy() error {
	for _, snapshot := range receipt.Before {
		if !snapshot.ReadOnly {
			object := &pinnedObject{Path: snapshot.Path, Identity: snapshot.Metadata.Identity}
			if err := probeAllowed(object, windows.FILE_GENERIC_READ|windows.FILE_GENERIC_WRITE); err != nil {
				return err
			}
			continue
		}
		object := &pinnedObject{Path: snapshot.Path}
		for _, access := range []uint32{windows.FILE_WRITE_DATA, windows.FILE_APPEND_DATA, windows.FILE_WRITE_EA,
			windows.FILE_WRITE_ATTRIBUTES, windows.WRITE_DAC, windows.WRITE_OWNER, windows.DELETE} {
			if err := probeDenied(object, access); err != nil {
				return err
			}
		}
	}
	return nil
}

func (receipt *pendingACLReceipt) publish() error {
	if receipt == nil {
		return nil
	}
	if !receipt.Verified || !receipt.JobDrained || !receipt.ACLRestored || !receipt.ProfileDeleted {
		return unsafePath()
	}
	var err error
	receipt.After, err = captureReceiptInputs(receipt.Request)
	if err != nil {
		return err
	}
	document := aclReceiptDocument{Version: 1, Nonce: receipt.Request.ACLReceipt.Nonce, Verified: true, JobDrained: true, ACLRestored: true,
		Files: make([]aclReceiptFile, 0, len(receipt.Before))}
	for index, before := range receipt.Before {
		after := receipt.After[index]
		if !sameReceiptMetadata(before.Metadata, after.Metadata, false) || before.State.ContentHash != after.State.ContentHash ||
			after.Metadata.Basic.ChangeTime < before.Metadata.Basic.ChangeTime || before.ReadOnly != after.ReadOnly {
			return conflict()
		}
		identity := [3]uint32{before.Metadata.Identity.VolumeSerialNumber, before.Metadata.Identity.FileIndexHigh, before.Metadata.Identity.FileIndexLow}
		if before.State.ChangeTime != after.State.ChangeTime && !receipt.ChangedIdentities[identity] {
			return conflict()
		}
		fileID := uint64(before.Metadata.Identity.FileIndexHigh)<<32 | uint64(before.Metadata.Identity.FileIndexLow)
		document.Files = append(document.Files, aclReceiptFile{Path: before.Path,
			Volume: strconv.FormatUint(uint64(before.Metadata.Identity.VolumeSerialNumber), 10), FileID: strconv.FormatUint(fileID, 10),
			Before: before.State, After: after.State, ReadOnly: before.ReadOnly})
	}
	return receipt.writeDocument(document)
}

func (receipt *pendingACLReceipt) writeDocument(document aclReceiptDocument) error {
	if err := validatePrivate(receipt.Parent.leaf(), receipt.User); err != nil {
		return err
	}
	if err := verifyCanonical(receipt.Parent.leaf()); err != nil {
		return err
	}
	if err := receipt.requireMissingTarget(); err != nil {
		return err
	}
	descriptor, err := privateDescriptor(receipt.User)
	if err != nil {
		return unsafePath()
	}
	contents, err := json.Marshal(document)
	if err != nil {
		return unsafePath()
	}
	contents = append(contents, '\n')
	file, err := openRelative(receipt.Parent.leaf().Handle, "receipt.json", windows.FILE_GENERIC_WRITE|windows.READ_CONTROL|windows.DELETE,
		0, windows.FILE_CREATE, false, descriptor, true)
	if err != nil {
		return classifyFileError(err)
	}
	completed := false
	defer func() {
		if !completed {
			_ = markForDeletion(file.Handle)
		}
		file.close()
	}()
	if err := validatePrivate(file, receipt.User); err != nil {
		return err
	}
	for len(contents) > 0 {
		var written uint32
		if err := windows.WriteFile(file.Handle, contents, &written, nil); err != nil || written == 0 {
			return unsafePath()
		}
		contents = contents[written:]
	}
	if err := windows.FlushFileBuffers(file.Handle); err != nil {
		return unsafePath()
	}
	completed = true
	return nil
}
