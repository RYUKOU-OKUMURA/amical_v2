import CoreGraphics
import Foundation

struct KeyResyncResult {
    let clearedRegularKeys: [Int]
    let clearedModifiers: [Int]
}

/// Manages configured shortcuts and determines if key events should be consumed
/// Thread-safe singleton that can be updated from IOBridge (background thread)
/// and queried from event tap callback (main thread)
class ShortcutManager {
    static let shared = ShortcutManager()

    private var pushToTalkKeys: [Int] = []
    private var toggleRecordingKeys: [Int] = []
    private var pasteLastTranscriptKeys: [Int] = []
    private var newNoteKeys: [Int] = []

    // ============================================================================
    // Modifier Key State Tracking (left/right)
    // ============================================================================
    // We track modifier key state via flagsChanged events and keep left/right
    // modifiers distinct (e.g., Shift vs RShift).
    //
    // NOTE: We do NOT trust event.flags on keyDown/keyUp for Fn, and we do not
    // rely on combined modifier state. The helper owns modifier state.
    // ============================================================================
    private var pressedModifierKeys = Set<Int>()
    // ============================================================================
    // Non-Modifier Key State Tracking
    // ============================================================================
    // We track currently pressed non-modifier keys across keyDown/keyUp events.
    // This is necessary for multi-key shortcuts like Shift+A+B where we need to
    // know that 'A' is still held when 'B' is pressed.
    //
    // WARNING: pressedRegularKeys can get stuck if keyUp events are missed
    // (e.g., event tap disabled by timeout, sleep/wake cycles, accessibility
    // permission changes). This will cause shortcuts to stop matching because
    // activeKeys retains extra keys. Recovery runs through reconcile(): on tap
    // disable (timeout / userInput) and on every recheckPressedKeys RPC, both of
    // which prune this set against OS truth off the event tap callback thread.
    // ============================================================================
    private var pressedRegularKeys = Set<Int>()

    private let lock = NSLock()

    private init() {}

    private func logToStderr(_ message: String) {
        HelperLogger.logToStderr(message)
    }

    /// Update the configured shortcuts
    /// Called from IOBridge when setShortcuts RPC is received
    func setShortcuts(
        pushToTalk: [Int],
        toggleRecording: [Int],
        pasteLastTranscript: [Int],
        newNote: [Int]
    ) {
        lock.lock()
        defer { lock.unlock() }
        self.pushToTalkKeys = pushToTalk
        self.toggleRecordingKeys = toggleRecording
        self.pasteLastTranscriptKeys = pasteLastTranscript
        self.newNoteKeys = newNote
        logToStderr(
            "[ShortcutManager] Shortcuts updated - PTT: \(pushToTalk), Toggle: \(toggleRecording), Paste: \(pasteLastTranscript), NewNote: \(newNote)"
        )
    }

    /// Update the tracked modifier key state (left/right)
    /// Called from event tap callback when flagsChanged event is received
    func setModifierKey(_ keyCode: Int, isDown: Bool) {
        lock.lock()
        defer { lock.unlock() }
        if isDown {
            pressedModifierKeys.insert(keyCode)
        } else {
            pressedModifierKeys.remove(keyCode)
        }
    }

    /// Check if a modifier is currently pressed
    func isModifierPressed(_ keyCode: Int) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return pressedModifierKeys.contains(keyCode)
    }

    /// Check if any tracked modifier maps to the given flag (left/right agnostic)
    func isAnyModifierPressed(_ flag: CGEventFlags) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return pressedModifierKeys.contains { modifierFlag(for: $0) == flag }
    }

    /// Add a regular (non-modifier) key to the tracked set
    /// Called from event tap callback on keyDown events
    func addRegularKey(_ keyCode: Int) {
        lock.lock()
        defer { lock.unlock() }
        pressedRegularKeys.insert(keyCode)
    }

    /// Remove a regular (non-modifier) key from the tracked set
    /// Called from event tap callback on keyUp events
    func removeRegularKey(_ keyCode: Int) {
        lock.lock()
        defer { lock.unlock() }
        pressedRegularKeys.remove(keyCode)
    }

    /// Check if a non-modifier key is actually pressed using CGEventSource.
    /// Must use .hidSystemState here: our event tap consumes shortcut key events
    /// (returns nil), which removes them from .combinedSessionState. This caused
    /// recheckPressedKeys to see held-but-consumed keys as "not pressed", emitting
    /// false keyUp events that stopped PTT recording mid-speech.
    ///
    /// IMPORTANT: Never call this (or flagsState) from the event tap callback —
    /// synchronous WindowServer queries can deadlock the tap. Reachable only via
    /// reconcile(), which its callers must invoke off the callback thread.
    private func isKeyActuallyPressed(_ keyCode: CGKeyCode) -> Bool {
        return CGEventSource.keyState(.hidSystemState, key: keyCode)
    }

    private struct ReconcileOutcome {
        let stale: Set<Int>
        let clearedModifiers: [Int]
        let clearedRegularKeys: [Int]
    }

    /// Check tracked keys (plus any extra caller-supplied codes) against OS truth,
    /// drop the stale ones from our own tracking, and report what was found.
    ///
    /// Always reconciles our OWN pressedModifierKeys/pressedRegularKeys, not just
    /// `extraKeyCodes`: those sets drive shouldConsumeKey(), so a key stuck here
    /// makes shortcuts stop being consumed and leak through to the foreground app,
    /// even after the TS side has already forgotten it.
    ///
    /// MUST NOT be called from the event tap callback — CGEventSource is a
    /// synchronous WindowServer round trip and can deadlock the tap. The lock is
    /// deliberately released across those queries.
    private func reconcile(extraKeyCodes: [Int]) -> ReconcileOutcome {
        lock.lock()
        let candidates = pressedModifierKeys.union(pressedRegularKeys).union(extraKeyCodes)
        lock.unlock()

        // Modifiers use .combinedSessionState: they pass through the event tap
        // unconsumed (via flagsChanged), so .combinedSessionState is accurate for
        // them and is more compatible with key remapping software (e.g. Karabiner).
        // Non-modifier keys use isKeyActuallyPressed (.hidSystemState) above.
        let flags = CGEventSource.flagsState(.combinedSessionState)
        var stale = Set<Int>()
        for keyCode in candidates {
            if let modifierFlag = modifierFlag(for: keyCode) {
                if !flags.contains(modifierFlag) {
                    stale.insert(keyCode)
                }
                continue
            }

            if !isKeyActuallyPressed(CGKeyCode(keyCode)) {
                stale.insert(keyCode)
            }
        }

        // A key genuinely pressed between the queries above and this prune would be
        // dropped here, but the window is sub-millisecond and the next keyDown (or
        // auto-repeat) re-adds it — far cheaper than an indefinitely stuck key.
        lock.lock()
        let clearedModifiers = pressedModifierKeys.intersection(stale).sorted()
        let clearedRegularKeys = pressedRegularKeys.intersection(stale).sorted()
        pressedModifierKeys.subtract(stale)
        pressedRegularKeys.subtract(stale)
        lock.unlock()

        if !clearedModifiers.isEmpty || !clearedRegularKeys.isEmpty {
            logToStderr(
                "[ShortcutManager] Reconcile: cleared stuck keys — modifiers: \(clearedModifiers), regular: \(clearedRegularKeys)"
            )
        }

        return ReconcileOutcome(
            stale: stale,
            clearedModifiers: clearedModifiers,
            clearedRegularKeys: clearedRegularKeys
        )
    }

    /// Check provided key codes against OS truth and return any stale entries.
    /// Called from the recheckPressedKeys RPC (background thread), NOT from the
    /// event tap callback.
    func getStalePressedKeyCodes(_ keyCodes: [Int]) -> [Int] {
        let outcome = reconcile(extraKeyCodes: keyCodes)
        let stale = keyCodes.filter { outcome.stale.contains($0) }

        if !stale.isEmpty {
            logToStderr("[ShortcutManager] Recheck: stale keys detected: \(stale)")
        }

        return stale
    }

    // modifierFlag(for:) is defined in ModifierFlagHelpers.swift

    /// Reconcile tracked pressed keys against OS truth and report what was cleared.
    /// Used when the event tap is disabled (timeout / userInput), where keyUp events
    /// may have been missed. Only keys the OS reports as released are cleared, so an
    /// in-progress push-to-talk survives the recovery.
    func reconcilePressedKeys() -> KeyResyncResult {
        let outcome = reconcile(extraKeyCodes: [])
        return KeyResyncResult(
            clearedRegularKeys: outcome.clearedRegularKeys,
            clearedModifiers: outcome.clearedModifiers
        )
    }

    /// Check if this key event should be consumed (prevent default behavior)
    /// Called from event tap callback for keyDown/keyUp events only
    func shouldConsumeKey(keyCode: Int) -> Bool {
        lock.lock()
        defer { lock.unlock() }

        // Early exit if no shortcuts configured
        if pushToTalkKeys.isEmpty
            && toggleRecordingKeys.isEmpty
            && pasteLastTranscriptKeys.isEmpty
            && newNoteKeys.isEmpty
        {
            return false
        }

        // Build set of currently active modifier keys (left/right distinct)
        let activeModifiers = pressedModifierKeys

        // Build full set of active keys (modifiers + tracked regular keys + current key)
        var activeKeys = activeModifiers
        activeKeys.formUnion(pressedRegularKeys)
        activeKeys.insert(keyCode)

        // PTT: consume if building toward the shortcut
        // - At least one modifier from the shortcut must be held (signals intent)
        // - All currently pressed keys must be part of the shortcut (activeKeys ⊆ pttKeys)
        let pttKeys = Set(pushToTalkKeys)
        let pttModifiers = pttKeys.intersection(modifierKeyCodeSet)
        let hasRequiredModifier = !pttModifiers.isEmpty && !pttModifiers.isDisjoint(with: activeModifiers)
        let pttMatch = !pttKeys.isEmpty && hasRequiredModifier && activeKeys.isSubset(of: pttKeys)

        // Toggle: exact match (only these keys pressed)
        let toggleKeys = Set(toggleRecordingKeys)
        let toggleMatch = !toggleKeys.isEmpty && toggleKeys == activeKeys

        // Paste last transcript: exact match (only these keys pressed)
        let pasteKeys = Set(pasteLastTranscriptKeys)
        let pasteMatch = !pasteKeys.isEmpty && pasteKeys == activeKeys

        // New note: exact match (only these keys pressed)
        let newNoteKeysSet = Set(newNoteKeys)
        let newNoteMatch = !newNoteKeysSet.isEmpty && newNoteKeysSet == activeKeys

        return pttMatch || toggleMatch || pasteMatch || newNoteMatch
    }
}
