import Foundation

/// `VESPER_DRY_HANDS=1`: a test run that decides and says everything and does nothing on the Mac.
/// No typing, keys, clicks or opening, no shell commands or file writes, no messages, sends or
/// approvals to sessions; what it would have done goes to the log. Reading the screen, files,
/// sessions and the day stays real, so a test sees what Vesper would do with the user at work.
enum DryRun {
    nonisolated static let on = ProcessInfo.processInfo.environment["VESPER_DRY_HANDS"] == "1"

    /// The computer agent's Mac tools that act; the others only read.
    nonisolated static let acting: Set<String> = ["press", "set_value", "focus", "type_text", "press_keys", "click", "scroll",
                                                  "open_app", "open_link", "copy_to_clipboard", "choose_file"]
    /// Claude's own tools that change things or reach other sessions.
    nonisolated static let agentTools: Set<String> = ["Bash", "Write", "Edit", "NotebookEdit", "SendMessage"]
}
