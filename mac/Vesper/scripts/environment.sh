# Source from the package directory. Keep compiler and SwiftPM state local.
export CLANG_MODULE_CACHE_PATH="$PWD/.build/module-cache"
export SWIFTPM_MODULECACHE_OVERRIDE="$CLANG_MODULE_CACHE_PATH"
export SWIFTPM_CUSTOM_CACHE_PATH="$PWD/.build/cache"
export TMPDIR="$PWD/.build/tmp"
mkdir -p "$CLANG_MODULE_CACHE_PATH" "$SWIFTPM_CUSTOM_CACHE_PATH" "$TMPDIR"
