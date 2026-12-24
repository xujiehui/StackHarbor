package main

import "strings"

func (request runRequest) isDeniedPath(path string) bool {
	for _, denied := range request.DenyReadPaths {
		if isWithinPath(path, denied) {
			return true
		}
	}
	for _, component := range strings.Split(path, `\`) {
		if strings.EqualFold(component, "SKILL.md") {
			return true
		}
	}
	return false
}

func (request runRequest) isWritablePath(path string) bool {
	if request.isDeniedPath(path) {
		return false
	}
	for _, writable := range request.WritePaths {
		if isWithinPath(path, writable) {
			return true
		}
	}
	return false
}

func (request runRequest) isAnchorPath(path string) bool {
	anchors := append([]string{request.Command, request.Cwd}, request.ReadPaths...)
	anchors = append(anchors, request.WritePaths...)
	anchors = append(anchors, request.DenyReadPaths...)
	for _, anchor := range anchors {
		if isWithinPath(anchor, path) {
			return true
		}
	}
	return request.isDeniedPath(path)
}

func (request runRequest) isMutablePath(path string) bool {
	return request.isWritablePath(path) && !request.isAnchorPath(path)
}
