import AppKit
import Foundation

struct Line: Decodable {
    let text: String
    let kind: String
}
struct Frame: Decodable {
    let title: String
    let left: [Line]
    let right: [Line]
    let seconds: Double
}

let frames = try JSONDecoder().decode([Frame].self, from: Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1])))
let output = URL(fileURLWithPath: CommandLine.arguments[2])
let width = 1200, height = 380
let font = NSFont.monospacedSystemFont(ofSize: 18, weight: .regular)
let small = NSFont.monospacedSystemFont(ofSize: 15, weight: .medium)
func color(_ r: Int, _ g: Int, _ b: Int) -> NSColor {
    NSColor(srgbRed: CGFloat(r)/255, green: CGFloat(g)/255, blue: CGFloat(b)/255, alpha: 1)
}
let background = color(13, 17, 23)
let bar = color(27, 34, 45)
let foreground = color(224, 232, 242)
let muted = color(151, 166, 185)
let green = color(115, 220, 171)
let border = color(47, 59, 75)

func rect(_ x: CGFloat, _ y: CGFloat, _ w: CGFloat, _ h: CGFloat, _ fill: NSColor) {
    fill.setFill()
    NSBezierPath(rect: NSRect(x: x, y: CGFloat(height) - y - h, width: w, height: h)).fill()
}
func text(_ value: String, _ x: CGFloat, _ y: CGFloat, _ tint: NSColor, _ face: NSFont = font) {
    (value as NSString).draw(at: NSPoint(x: x, y: CGFloat(height) - y - face.pointSize - 4),
                              withAttributes: [.font: face, .foregroundColor: tint])
}
func pane(_ lines: [Line], _ x: CGFloat, _ w: CGFloat) {
    // Wrap rather than truncate actual stdout, including long JSON lines.
    let characterWidth = ("M" as NSString).size(withAttributes: [.font: font]).width
    let columns = Int((w - 34) / characterWidth)
    let rows: [(String, NSColor)] = lines.flatMap { line in
        let tint = line.kind == "command" ? green : (line.kind == "muted" ? muted : foreground)
        let chars = Array(line.text)
        if chars.isEmpty { return [("", tint)] }
        return stride(from: 0, to: chars.count, by: columns).map { start in
            (String(chars[start..<min(start + columns, chars.count)]), tint)
        }
    }
    let visible = rows.suffix(12)
    for (i, row) in visible.enumerated() {
        text(row.0, x + 16, 88 + CGFloat(i) * 22, row.1)
    }
}
for (index, frame) in frames.enumerated() {
    let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: width, pixelsHigh: height,
                                   bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                                   colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)
    rect(0, 0, CGFloat(width), CGFloat(height), background)
    rect(0, 0, CGFloat(width), 42, bar)
    for (i, tint) in [color(237, 108, 107), color(232, 184, 93), color(99, 194, 137)].enumerated() {
        tint.setFill()
        NSBezierPath(ovalIn: NSRect(x: 17 + CGFloat(i) * 19, y: CGFloat(height) - 27, width: 11, height: 11)).fill()
    }
    text("Fileage  /  " + frame.title, 88, 11, foreground, small)
    rect(0, 42, CGFloat(width), 34, bar)
    rect(0, 76, CGFloat(width), 1, border)
    rect(832, 42, 1, CGFloat(height) - 42, border)
    text("TERMINAL 1  ·  fileage", 16, 49, muted, small)
    text("TERMINAL 2  ·  project", 849, 49, muted, small)
    pane(frame.left, 0, 832)
    pane(frame.right, 833, 367)
    NSGraphicsContext.restoreGraphicsState()
    let path = output.appendingPathComponent(String(format: "%04d.png", index))
    try bitmap.representation(using: .png, properties: [:])!.write(to: path)
}
