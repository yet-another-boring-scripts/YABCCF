package main

import (
	"encoding/base64"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

// The web UI's file browser asks for the files of a project that lives on this computer: the server sends an "fs" frame
// (op tree | read | write), we answer with "fsr". Paths must stay inside the project folder the server names.

var treeSkip = map[string]bool{
	"node_modules": true, ".git": true, ".svn": true, ".hg": true,
	"dist": true, "build": true, ".next": true, ".nuxt": true, ".cache": true, ".parcel-cache": true,
	"__pycache__": true, ".pytest_cache": true, ".mypy_cache": true, ".tox": true, "venv": true, ".venv": true,
	"target": true, "vendor": true, ".gradle": true, ".idea": true, "coverage": true, ".nyc_output": true,
}

const (
	treeMaxEntries = 10000
	treeMaxDepth   = 10
	readMaxBytes   = 10 << 20
)

type fsError struct {
	status int
	msg    string
}

func (e *fsError) Error() string { return e.msg }

func insideRoot(root, p string) (string, error) {
	if root == "" || p == "" {
		return "", &fsError{400, "path is required"}
	}
	if !filepath.IsAbs(p) {
		p = filepath.Join(root, p)
	}
	p = filepath.Clean(p)
	rel, err := filepath.Rel(filepath.Clean(root), p)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(os.PathSeparator)) {
		return "", &fsError{403, "path is outside the project"}
	}
	return p, nil
}

func rwx(bits os.FileMode) string {
	s := []byte("---")
	if bits&4 != 0 {
		s[0] = 'r'
	}
	if bits&2 != 0 {
		s[1] = 'w'
	}
	if bits&1 != 0 {
		s[2] = 'x'
	}
	return string(s)
}

func buildTree(dir string, depth int, left *int) []map[string]any {
	ents, err := os.ReadDir(dir)
	if err != nil {
		return []map[string]any{}
	}
	items := []map[string]any{}
	for _, e := range ents {
		if e.IsDir() && treeSkip[e.Name()] {
			continue
		}
		if *left <= 0 {
			break
		}
		*left--
		p := filepath.Join(dir, e.Name())
		it := map[string]any{"name": e.Name(), "path": p, "type": "file", "size": 0, "modified": nil, "permissions": "000", "permissionsRwx": "---------"}
		if e.IsDir() {
			it["type"] = "directory"
		}
		if st, err := os.Lstat(p); err == nil {
			m := st.Mode().Perm()
			it["size"] = st.Size()
			it["modified"] = st.ModTime().UTC().Format(time.RFC3339Nano)
			it["permissions"] = fmt.Sprintf("%d%d%d", (m>>6)&7, (m>>3)&7, m&7)
			it["permissionsRwx"] = rwx(m>>6&7) + rwx(m>>3&7) + rwx(m&7)
			if st.Mode()&os.ModeSymlink != 0 {
				it["isSymlink"] = true
			}
		}
		if e.IsDir() && depth < treeMaxDepth {
			it["children"] = buildTree(p, depth+1, left)
		}
		items = append(items, it)
	}
	sort.SliceStable(items, func(i, j int) bool {
		a, b := items[i], items[j]
		if a["type"] != b["type"] {
			return a["type"] == "directory"
		}
		return strings.ToLower(a["name"].(string)) < strings.ToLower(b["name"].(string))
	})
	return items
}

func fsDo(m Msg) (any, error) {
	root := filepath.Clean(m.Root)
	switch m.Op {
	case "tree":
		if st, err := os.Stat(root); err != nil || !st.IsDir() {
			return nil, &fsError{404, "Project path not found: " + m.Root}
		}
		left := treeMaxEntries
		return buildTree(root, 0, &left), nil
	case "read":
		p, err := insideRoot(root, m.Path)
		if err != nil {
			return nil, err
		}
		st, err := os.Stat(p)
		if err != nil {
			return nil, &fsError{404, "File not found"}
		}
		if st.IsDir() {
			return nil, &fsError{400, "Path is a directory, not a file"}
		}
		if st.Size() > readMaxBytes {
			return nil, &fsError{413, "File is too large to open"}
		}
		b, err := os.ReadFile(p)
		if err != nil {
			return nil, &fsError{403, "Permission denied"}
		}
		return map[string]any{"d": base64.StdEncoding.EncodeToString(b), "path": p}, nil
	case "write":
		p, err := insideRoot(root, m.Path)
		if err != nil {
			return nil, err
		}
		if err := os.WriteFile(p, []byte(m.Content), 0o644); err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return nil, &fsError{404, "File or directory not found"}
			}
			return nil, &fsError{403, "Permission denied"}
		}
		return map[string]any{"success": true, "path": p, "message": "File saved successfully"}, nil
	}
	return nil, &fsError{400, "unknown operation"}
}

func (r *Runner) fs(m Msg) {
	go func() {
		out := map[string]any{"t": "fsr", "rid": m.Rid, "status": 200}
		data, err := fsDo(m)
		if err != nil {
			status := 500
			var fe *fsError
			if errors.As(err, &fe) {
				status = fe.status
			}
			out["status"], out["error"] = status, err.Error()
		} else {
			out["data"] = data
		}
		r.send(out)
	}()
}
