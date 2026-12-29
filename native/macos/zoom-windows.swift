import CoreGraphics
import Foundation

// Window Server uses the same top-left origin and logical points as Electron.
// Only the bounds of visible Zoom panels leave this process.
let zoomOwners: Set<String> = ["zoom.us", "zoom workplace", "zoom", "cpthost", "zoom meetings"]

func sample() -> String {
    if CGEventSource.buttonState(.combinedSessionState, button: .left) { return "null" }
    guard let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements],
                                                   kCGNullWindowID) as? [[String: Any]] else { return "null" }
    var panels = [[Int]]()
    for window in windows {
        guard let owner = window[kCGWindowOwnerName as String] as? String,
              zoomOwners.contains(owner.lowercased()),
              let layer = window[kCGWindowLayer as String] as? Int, layer > 0,
              (window[kCGWindowAlpha as String] as? Double ?? 1) > 0,
              let bounds = window[kCGWindowBounds as String] as? [String: Any],
              let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary) else { continue }
        let r = rect.integral
        panels.append([Int(r.minX), Int(r.minY), Int(r.width), Int(r.height)])
    }
    guard let data = try? JSONSerialization.data(withJSONObject: panels) else { return "null" }
    return String(decoding: data, as: UTF8.self)
}

// One reply per request. EOF also shuts us down if the parent exits unexpectedly.
while readLine() != nil {
    autoreleasepool { print(sample()) }
    fflush(stdout)
}