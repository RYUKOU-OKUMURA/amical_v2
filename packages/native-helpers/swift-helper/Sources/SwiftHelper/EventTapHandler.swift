import ApplicationServices
import CoreGraphics
import Foundation

// Function to handle the event tap
func eventTapCallback(
    proxy: CGEventTapProxy, type: CGEventType, event: CGEvent, refcon: UnsafeMutableRawPointer?
) -> Unmanaged<CGEvent>? {
    guard let refcon = refcon else {
        return Unmanaged.passRetained(event)
    }
    let anInstance = Unmanaged<SwiftHelper>.fromOpaque(refcon).takeUnretainedValue()

    // Skip events we synthesized (e.g., Cmd+V for paste) to prevent feedback loops
    if event.getIntegerValueField(.eventSourceUserData) == SELF_GENERATED_EVENT_TAG {
        return Unmanaged.passRetained(event)
    }

    if type == .keyDown || type == .keyUp {
        let shouldConsume = handleKeyEvent(anInstance, type: type, event: event)
        return shouldConsume ? nil : Unmanaged.passRetained(event)
    } else if type == .flagsChanged {
        handleFlagsChangedEvent(anInstance, event: event)
    } else if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
        handleTapDisabledEvent(anInstance, type: type)
    }

    return Unmanaged.passRetained(event)
}

private func handleKeyEvent(_ helper: SwiftHelper, type: CGEventType, event: CGEvent) -> Bool {
    let keyCode = event.getIntegerValueField(.keyboardEventKeycode)
    let eventTypeString = (type == .keyDown) ? "keyDown" : "keyUp"

    // Modifiers are handled via flagsChanged to preserve left/right identity
    if isModifierKeyCode(Int(keyCode)) {
        return false
    }

    // Track regular key state for multi-key shortcuts
    // We need to track which non-modifier keys are held down so that
    // shortcuts like Shift+A+B can work properly
    if type == .keyUp {
        ShortcutManager.shared.removeRegularKey(Int(keyCode))
    }

    // Do NOT call CGEventSource.keyState/flagsState here.
    // Those are synchronous WindowServer queries and can deadlock the event tap
    // callback (see docs/fix-event-tap-hang-instructions.md). Stuck key recovery
    // runs off this thread instead, via ShortcutManager's reconcile path — driven
    // by the periodic recheckPressedKeys RPC and by tap-disable recovery below.

    // Emit the current key event
    emitHelperEvent(helper, type: eventTypeString, keyName: nil, keyCode: Int(keyCode), event: event)

    if type == .keyDown {
        ShortcutManager.shared.addRegularKey(Int(keyCode))
    }

    // Check if this key event matches a configured shortcut and should be consumed
    return ShortcutManager.shared.shouldConsumeKey(keyCode: Int(keyCode))
}

private func handleFlagsChangedEvent(_ helper: SwiftHelper, event: CGEvent) {
    // Handle modifier state changes (like Fn/Cmd/Ctrl/Alt/Shift)
    // Modifier-only events always pass through - they don't cause unwanted behavior on their own
    let keyCode = Int(event.getIntegerValueField(.keyboardEventKeycode))
    guard isModifierKeyCode(keyCode) else {
        return
    }

    // ====================================================================
    // IMPORTANT: Track modifier state via flagsChanged (NOT keyDown flags)
    // ====================================================================
    // macOS reports UNRELIABLE .maskSecondaryFn on keyDown events,
    // especially on MacBooks. The flag can be TRUE even when Fn is NOT
    // pressed! flagsChanged events are reliable, so we track modifier state
    // here and use it in ShortcutManager.shouldConsumeKey().
    // See ShortcutManager.swift for more details.
    // ====================================================================
    guard let flag = modifierFlag(for: keyCode) else {
        return
    }

    let isDown = event.flags.contains(flag)
    let wasDown = ShortcutManager.shared.isModifierPressed(keyCode)
    if wasDown == isDown {
        return
    }

    ShortcutManager.shared.setModifierKey(keyCode, isDown: isDown)

    let eventTypeString = isDown ? "keyDown" : "keyUp"
    emitHelperEvent(helper, type: eventTypeString, keyName: nil, keyCode: keyCode, event: event)
}

/// Off-callback queue for tap-disable recovery. Reconciling key state queries
/// WindowServer synchronously, which must never happen inside the tap callback.
private let tapRecoveryQueue = DispatchQueue(
    label: "com.amical.swifthelper.tap-recovery",
    qos: .userInitiated
)

private func handleTapDisabledEvent(_ helper: SwiftHelper, type: CGEventType) {
    // Re-enable first: the tap is dead until this runs, so do nothing before it.
    if let tap = helper.eventTap {
        CGEvent.tapEnable(tap: tap, enable: true)
    }

    let reason = type == .tapDisabledByTimeout ? "timeout" : "userInput"
    HelperLogger.logToStderr(
        "[EventTap] Event tap disabled by \(reason); re-enabled, reconciling key state"
    )

    // KeyUp events may have been missed while the tap was disabled. Reconcile off
    // the callback thread so only keys the OS reports as released get cleared —
    // clearing unconditionally would cut off an in-progress push-to-talk recording.
    tapRecoveryQueue.async {
        let cleared = ShortcutManager.shared.reconcilePressedKeys()
        emitSyntheticKeyUps(helper, keyCodes: cleared.clearedModifiers + cleared.clearedRegularKeys)
    }
}

