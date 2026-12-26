.PHONY: dev build build-all build-mac build-darwin-arm64 build-darwin-x64 prepare-dist bump-version build-linux build-linux-x64 build-linux-x64-modern build-linux-x64-kernel-4.19 build-linux-x64-legacy build-linux-arm64 build-linux-arm64-kernel-4.19 build-kylin build-kylin-arm64 build-kylin-x86-64 fix lint lint-ci test typecheck deps install clean

# 安装目录默认 ~/.local/bin（用户可写、常在 PATH）；可用 BIN_DIR 覆盖，如 make install BIN_DIR=/opt/homebrew/bin
BIN_DIR ?= $(HOME)/.local/bin
DIST_DIR ?= dist
DOCTOR_ENTRY ?= $(abspath src/app/entry.ts)
DOCTOR_NODE_OUTFILE ?= $(DIST_DIR)/doctor.mjs
DOCTOR_COMMANDS ?= all
export DOCTOR_COMMANDS
BUNDLE_RUNTIME ?= true
ifeq ($(filter $(BUNDLE_RUNTIME),true false),)
$(error BUNDLE_RUNTIME must be true or false)
endif
DOCTOR_CLI_VERSION ?= $(shell cat ../VERSION)
DOCTOR_ARTIFACT_PREFIX := doctor-$(DOCTOR_CLI_VERSION)
TEST_FILES ?=

deps:
	bun install

# 默认递增 patch；也可通过 `make bump-version VERSION=1.2.3` 指定版本。
bump-version:
	bun scripts/bump-version.ts $(VERSION)

# 编译并安装到本机 PATH：make install && doctor version
install: $(if $(filter true,$(BUNDLE_RUNTIME)),build-mac,build-node)
	@mkdir -p $(BIN_DIR)
	install -m 755 $(DIST_DIR)/doctor $(BIN_DIR)/doctor
	$(if $(filter false,$(BUNDLE_RUNTIME)),install -m 644 $(DIST_DIR)/doctor.mjs $(BIN_DIR)/doctor.mjs,@true)
	@echo "installed: $(BIN_DIR)/doctor"

dev:
	bun run --watch $(DOCTOR_ENTRY)

# 构建本机 CLI 并验证打包行为。跨平台发布矩阵使用 build-all。
build: $(if $(filter true,$(BUNDLE_RUNTIME)),build-host,build-node)
	DOCTOR_TEST_EXECUTABLE="$(if $(filter true,$(BUNDLE_RUNTIME)),$(abspath $(DIST_DIR)/doctor))" bun test ./packaging/*.build.ts

.PHONY: build-host
build-host: prepare-dist
	bun scripts/build-bun-doctor.ts --entry $(DOCTOR_ENTRY) --outfile $(DIST_DIR)/doctor --commands '$(DOCTOR_COMMANDS)'

.PHONY: build-node
build-node: prepare-dist
	bun scripts/build-node-doctor.ts --entry $(DOCTOR_ENTRY) --outfile $(DOCTOR_NODE_OUTFILE) --commands '$(DOCTOR_COMMANDS)'

prepare-dist:
	@mkdir -p $(DIST_DIR)

build-mac: prepare-dist
	bun scripts/build-bun-doctor.ts --entry $(DOCTOR_ENTRY) --target bun-darwin-arm64 --outfile $(DIST_DIR)/doctor --commands '$(DOCTOR_COMMANDS)'

# 一键产出全部受支持平台的独立 binary，文件名可直接区分 OS / arch 后分发。
build-all: build-darwin-arm64 build-darwin-x64 build-linux build-kylin

build-darwin-arm64: prepare-dist
	bun scripts/build-bun-doctor.ts --entry $(DOCTOR_ENTRY) --target bun-darwin-arm64 --outfile $(DIST_DIR)/$(DOCTOR_ARTIFACT_PREFIX)-darwin-arm64 --commands '$(DOCTOR_COMMANDS)'

build-darwin-x64: prepare-dist
	bun scripts/build-bun-doctor.ts --entry $(DOCTOR_ENTRY) --target bun-darwin-x64 --outfile $(DIST_DIR)/$(DOCTOR_ARTIFACT_PREFIX)-darwin-x64 --commands '$(DOCTOR_COMMANDS)'

# doctor collect 面向客户现场运维机（多为 Linux），交叉编译产出独立 binary。
build-linux: build-linux-x64 build-linux-arm64 build-linux-arm64-kernel-4.19

build-linux-x64: build-linux-x64-modern build-linux-x64-kernel-4.19 build-linux-x64-legacy

build-linux-x64-modern: prepare-dist
	bun scripts/build-bun-doctor.ts --entry $(DOCTOR_ENTRY) --target bun-linux-x64-baseline --outfile $(DIST_DIR)/$(DOCTOR_ARTIFACT_PREFIX)-debian-x64-kernel-5.6-glibc-2.25 --commands '$(DOCTOR_COMMANDS)'

# Same Bun executable, with a separate artifact label for the verified 4.19/glibc 2.28 host class.
build-linux-x64-kernel-4.19: build-linux-x64-modern
	cp $(DIST_DIR)/$(DOCTOR_ARTIFACT_PREFIX)-debian-x64-kernel-5.6-glibc-2.25 $(DIST_DIR)/$(DOCTOR_ARTIFACT_PREFIX)-debian-x64-kernel-4.19-glibc-2.28

build-linux-x64-legacy: prepare-dist
	DOCTOR_ENTRY=$(DOCTOR_ENTRY) bash scripts/build-linux-x64-legacy.sh $(DIST_DIR)/$(DOCTOR_ARTIFACT_PREFIX)-debian-x64-kernel-3.10-glibc-2.17

build-linux-arm64: prepare-dist
	bun scripts/build-bun-doctor.ts --entry $(DOCTOR_ENTRY) --target bun-linux-arm64 --outfile $(DIST_DIR)/$(DOCTOR_ARTIFACT_PREFIX)-debian-arm64-kernel-5.6-glibc-2.25 --commands '$(DOCTOR_COMMANDS)'

build-linux-arm64-kernel-4.19: build-linux-arm64
	cp $(DIST_DIR)/$(DOCTOR_ARTIFACT_PREFIX)-debian-arm64-kernel-5.6-glibc-2.25 $(DIST_DIR)/$(DOCTOR_ARTIFACT_PREFIX)-debian-arm64-kernel-4.19-glibc-2.28

# 麒麟使用 Node SEA，避免 Bun 在 ARM64 64KB 页系统上启动失败。
build-kylin: build-kylin-arm64 build-kylin-x86-64

build-kylin-arm64: prepare-dist
	bun scripts/build-node-sea-doctor.ts --entry $(DOCTOR_ENTRY) --arch arm64 --outfile $(DIST_DIR)/$(DOCTOR_ARTIFACT_PREFIX)-kylin-arm64-kernel-4.19-glibc-2.28 --commands '$(DOCTOR_COMMANDS)'

build-kylin-x86-64: prepare-dist
	bun scripts/build-node-sea-doctor.ts --entry $(DOCTOR_ENTRY) --arch x64 --outfile $(DIST_DIR)/$(DOCTOR_ARTIFACT_PREFIX)-kylin-x86-64-kernel-4.19-glibc-2.28 --commands '$(DOCTOR_COMMANDS)'

test:
	$(if $(filter packaging/% ./packaging/%,$(TEST_FILES)),$(error Packaging cases belong to make build))
	bun test $(if $(strip $(TEST_FILES)),$(TEST_FILES),./tests)

typecheck:
	bunx tsc --noEmit

fix:
	@true

lint: typecheck

lint-ci: lint

clean:
	rm -rf $(DIST_DIR) node_modules
