# Tests need an installed @cloudcli-ai/cloudcli (see CONTRIBUTING.md); set CLOUDCLI_APP if it is not the global install.
.PHONY: test test-overlay test-go check
test:
	npm test
test-overlay:
	npm run test:overlay
test-go:
	npm run test:go
check: test test-go
	npm run check:versions
