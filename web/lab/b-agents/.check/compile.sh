export TMPDIR="$PWD/.check"
export HOME="$PWD/.check"
python3 .check/bridge.py "$(xcrun --show-sdk-path)/System/Library/Frameworks/OpenGL.framework/Versions/A/Headers/gl3.h" > .check/bridge.cpp
clang++ -std=c++17 -I/opt/homebrew/include/node -framework OpenGL -bundle -undefined dynamic_lookup -o .check/gl.node .check/bridge.cpp
