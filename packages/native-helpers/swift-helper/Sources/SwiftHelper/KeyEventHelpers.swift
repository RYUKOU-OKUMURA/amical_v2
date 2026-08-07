import CoreGraphics
import Foundation

/// Check whether a keycode is a modifier we track.
func isModifierKeyCode(_ keyCode: Int) -> Bool {
    return modifierKeyCodeSet.contains(keyCode)
}

/// Build a key event payload from the current CGEvent
func buildKeyPayload(keyName: String?, keyCode: Int?, event: CGEvent) -> KeyEventPayload {
    return KeyEventPayload(
        key: keyName,
        code: nil,
        altKey: event.flags.contains(.maskAlternate),
        ctrlKey: event.flags.contains(.maskControl),
        shiftKey: event.flags.contains(.maskShift),
        metaKey: event.flags.contains(.maskCommand),
        keyCode: keyCode,
        fnKeyPressed: ShortcutManager.shared.isModifierPressed(fnKeyCode)
    )
}

/// Emit a helper event to stdout
func emitHelperEvent(
    _ helper: SwiftHelper,
    type: String,
    keyName: String?,
    keyCode: Int?,
    event: CGEvent
) {
    let payload = buildKeyPayload(keyName: keyName, keyCode: keyCode, event: event)
    let helperEvent = HelperEvent(
        type: type,
        payload: payload,
        timestamp: ISO8601DateFormatter().string(from: Date())
    )
    helper.sendKeyEvent(helperEvent)
}

/// Emit synthetic keyUp events for keys cleared without a real CGEvent to build from.
/// Used by tap-disable recovery: the tapDisabled event carries no usable flags, so
/// modifier state is read from ShortcutManager (already reconciled) instead.
func emitSyntheticKeyUps(_ helper: SwiftHelper, keyCodes: [Int]) {
    for keyCode in keyCodes {
        let payload = KeyEventPayload(
            key: nil,
            code: nil,
            altKey: ShortcutManager.shared.isAnyModifierPressed(.maskAlternate),
            ctrlKey: ShortcutManager.shared.isAnyModifierPressed(.maskControl),
            shiftKey: ShortcutManager.shared.isAnyModifierPressed(.maskShift),
            metaKey: ShortcutManager.shared.isAnyModifierPressed(.maskCommand),
            keyCode: keyCode,
            fnKeyPressed: ShortcutManager.shared.isModifierPressed(fnKeyCode)
        )
        let helperEvent = HelperEvent(
            type: "keyUp",
            payload: payload,
            timestamp: ISO8601DateFormatter().string(from: Date())
        )
        helper.sendKeyEvent(helperEvent)
    }
}
