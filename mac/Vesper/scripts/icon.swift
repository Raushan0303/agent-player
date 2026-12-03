// Fallback for restricted environments where iconutil cannot encode even
// its own icon sets. ICNS entries contain the original PNGs from sips.
import Foundation

let source = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
let destination = URL(fileURLWithPath: CommandLine.arguments[2])
let representations = [
    ("icp4", 16, ""), ("ic11", 16, "@2x"), ("icp5", 32, ""), ("ic12", 32, "@2x"),
    ("ic07", 128, ""), ("ic13", 128, "@2x"), ("ic08", 256, ""), ("ic14", 256, "@2x"),
    ("ic09", 512, ""), ("ic10", 512, "@2x")
]

func chunk(_ type: String, _ bytes: Data) -> Data {
    var size = UInt32(bytes.count + 8).bigEndian
    var data = Data(type.utf8)
    withUnsafeBytes(of: &size) { data.append(contentsOf: $0) }
    data.append(bytes)
    return data
}

var entries = Data()
for (type, size, scale) in representations {
    let url = source.appendingPathComponent("icon_\(size)x\(size)\(scale).png")
    entries.append(chunk(type, try Data(contentsOf: url)))
}
try chunk("icns", entries).write(to: destination, options: .atomic)
