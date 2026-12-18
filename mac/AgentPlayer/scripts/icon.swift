// Draws Agent Player's app icon (1024 px PNG) in the Obsidian look: a dark tile with the
// Vesper Core particle globe, its tick ring, one amber "needs you" diamond and corner ticks.
// Usage: swift scripts/icon.swift out.png
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

let output = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "icon-1024.png"
let side = 1024
let space = CGColorSpace(name: CGColorSpace.sRGB)!
guard let ctx = CGContext(data: nil, width: side, height: side, bitsPerComponent: 8, bytesPerRow: 0, space: space,
                          bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { fatalError("no context") }

func color(_ hex: UInt32, _ alpha: CGFloat = 1) -> CGColor {
    CGColor(srgbRed: CGFloat((hex >> 16) & 255) / 255, green: CGFloat((hex >> 8) & 255) / 255,
            blue: CGFloat(hex & 255) / 255, alpha: alpha)
}
func mix(_ a: UInt32, _ b: UInt32, _ t: CGFloat, _ alpha: CGFloat) -> CGColor {
    func channel(_ shift: UInt32) -> CGFloat {
        let x = CGFloat((a >> shift) & 255), y = CGFloat((b >> shift) & 255)
        return (x + (y - x) * t) / 255
    }
    return CGColor(srgbRed: channel(16), green: channel(8), blue: channel(0), alpha: alpha)
}

let teal: UInt32 = 0x2dd4bf, tealSoft: UInt32 = 0x5eead4, cream: UInt32 = 0xf4f1ea, amber: UInt32 = 0xf59e0b
let center = CGPoint(x: 512, y: 512)
let tile = CGRect(x: 100, y: 100, width: 824, height: 824)
let shape = CGPath(roundedRect: tile, cornerWidth: 186, cornerHeight: 186, transform: nil)

// Drop shadow under the tile.
ctx.saveGState()
ctx.setShadow(offset: CGSize(width: 0, height: -14), blur: 30, color: color(0x000000, 0.5))
ctx.addPath(shape)
ctx.setFillColor(color(0x05070b))
ctx.fillPath()
ctx.restoreGState()

ctx.saveGState()
ctx.addPath(shape)
ctx.clip()
// Body: raised obsidian at the top falling to the page black.
let body = CGGradient(colorsSpace: space, colors: [color(0x151c27), color(0x05070b)] as CFArray, locations: [0, 1])!
ctx.drawLinearGradient(body, start: CGPoint(x: 512, y: tile.maxY), end: CGPoint(x: 512, y: tile.minY), options: [])
// The page's plus grid.
ctx.setStrokeColor(color(cream, 0.06))
ctx.setLineWidth(2)
var gx = tile.minX + 58.0
while gx < tile.maxX {
    var gy = tile.minY + 58.0
    while gy < tile.maxY {
        ctx.move(to: CGPoint(x: gx - 7, y: gy)); ctx.addLine(to: CGPoint(x: gx + 7, y: gy))
        ctx.move(to: CGPoint(x: gx, y: gy - 7)); ctx.addLine(to: CGPoint(x: gx, y: gy + 7))
        gy += 101
    }
    gx += 101
}
ctx.strokePath()
// Teal light behind the core.
let halo = CGGradient(colorsSpace: space, colors: [color(teal, 0.30), color(teal, 0.07), color(teal, 0)] as CFArray,
                      locations: [0, 0.55, 1])!
ctx.drawRadialGradient(halo, startCenter: center, startRadius: 0, endCenter: center, endRadius: 380, options: [])

// Tick ring.
let ring: CGFloat = 300
ctx.setStrokeColor(color(teal, 0.42))
ctx.setLineWidth(3)
ctx.addEllipse(in: CGRect(x: center.x - ring, y: center.y - ring, width: ring * 2, height: ring * 2))
ctx.strokePath()
for i in 0..<120 {
    let angle = CGFloat(i) / 120 * .pi * 2
    let long = i % 10 == 0
    let r0 = ring + 12, r1 = ring + (long ? 34 : 22)
    ctx.move(to: CGPoint(x: center.x + cos(angle) * r0, y: center.y + sin(angle) * r0))
    ctx.addLine(to: CGPoint(x: center.x + cos(angle) * r1, y: center.y + sin(angle) * r1))
}
ctx.setStrokeColor(color(cream, 0.26))
ctx.setLineWidth(2.5)
ctx.strokePath()

// The particle globe: a Fibonacci sphere, tilted, drawn back to front.
let count = 620
let radius: CGFloat = 222
let golden = Double.pi * (3 - 5.0.squareRoot())
let tilt = 0.42, yaw = 0.55
var points: [(x: CGFloat, y: CGFloat, z: CGFloat)] = []
for i in 0..<count {
    let y = 1 - (Double(i) + 0.5) / Double(count) * 2
    let r = (1 - y * y).squareRoot()
    let theta = golden * Double(i)
    var x = cos(theta) * r, z = sin(theta) * r, h = y
    let x1 = x * cos(yaw) + z * sin(yaw), z1 = -x * sin(yaw) + z * cos(yaw)
    x = x1; z = z1
    let h2 = h * cos(tilt) - z * sin(tilt), z2 = h * sin(tilt) + z * cos(tilt)
    h = h2; z = z2
    points.append((CGFloat(x), CGFloat(h), CGFloat(z)))
}
points.sort { $0.z < $1.z }
for p in points {
    let depth = (p.z + 1) / 2
    let dot = 2.4 + 4.6 * depth
    let alpha = 0.10 + 0.90 * pow(depth, 1.6)
    let tint = depth > 0.86 ? mix(tealSoft, cream, (depth - 0.86) / 0.14 * 0.55, alpha) : mix(teal, tealSoft, depth, alpha)
    if depth > 0.7 {
        ctx.saveGState()
        ctx.setShadow(offset: .zero, blur: 10, color: color(teal, 0.7 * depth))
    }
    ctx.setFillColor(tint)
    ctx.fillEllipse(in: CGRect(x: center.x + p.x * radius - dot, y: center.y + p.y * radius - dot, width: dot * 2, height: dot * 2))
    if depth > 0.7 { ctx.restoreGState() }
}

// One hand raised: an amber diamond riding the ring.
let at = CGFloat(38) / 180 * .pi
let d = CGPoint(x: center.x + cos(at) * ring, y: center.y + sin(at) * ring)
let half: CGFloat = 24
let diamond = CGMutablePath()
diamond.move(to: CGPoint(x: d.x, y: d.y + half))
diamond.addLine(to: CGPoint(x: d.x + half, y: d.y))
diamond.addLine(to: CGPoint(x: d.x, y: d.y - half))
diamond.addLine(to: CGPoint(x: d.x - half, y: d.y))
diamond.closeSubpath()
ctx.saveGState()
ctx.setShadow(offset: .zero, blur: 22, color: color(amber, 0.9))
ctx.addPath(diamond)
ctx.setFillColor(color(0x140d02))
ctx.fillPath()
ctx.restoreGState()
ctx.addPath(diamond)
ctx.setStrokeColor(color(amber))
ctx.setLineWidth(5)
ctx.strokePath()

// Corner ticks, like the Core's panels.
let inset: CGFloat = 92, arm: CGFloat = 46
ctx.setStrokeColor(color(cream, 0.5))
ctx.setLineWidth(4.5)
ctx.setLineCap(.square)
for (cx, cy, sx, sy) in [(tile.minX + inset, tile.maxY - inset, 1.0, -1.0), (tile.maxX - inset, tile.maxY - inset, -1.0, -1.0),
                         (tile.minX + inset, tile.minY + inset, 1.0, 1.0), (tile.maxX - inset, tile.minY + inset, -1.0, 1.0)] {
    ctx.move(to: CGPoint(x: cx + arm * sx, y: cy))
    ctx.addLine(to: CGPoint(x: cx, y: cy))
    ctx.addLine(to: CGPoint(x: cx, y: cy + arm * sy))
}
ctx.strokePath()
ctx.restoreGState()

// Hairline edge and a faint top light.
ctx.addPath(CGPath(roundedRect: tile.insetBy(dx: 1.5, dy: 1.5), cornerWidth: 185, cornerHeight: 185, transform: nil))
ctx.setStrokeColor(color(0x94a3b8, 0.30))
ctx.setLineWidth(3)
ctx.strokePath()

guard let image = ctx.makeImage(),
      let destination = CGImageDestinationCreateWithURL(URL(fileURLWithPath: output) as CFURL, UTType.png.identifier as CFString, 1, nil)
else { fatalError("could not write \(output)") }
CGImageDestinationAddImage(destination, image, nil)
guard CGImageDestinationFinalize(destination) else { fatalError("could not write \(output)") }
print("icon: \(output)")
