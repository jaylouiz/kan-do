// Apple Intelligence bridge (#948): "Unterteilen" asks the on-device model (Foundation Models) for a few small steps
// of a task. Foundation Models has a Swift API only, so this file is compiled by `build.rs` into a static library that
// the app links (issue #948, D1); Rust calls the two C functions below (`src/apple_intelligence.rs`).
//
// - `kd_ai_availability()` never blocks and never prompts: the model's state as a small number.
// - `kd_ai_suggest(...)` starts one request and answers once through the callback, on a thread of its own: status 0
//   with a JSON array of step titles, else a non-zero status with a fixed error name (no platform text).
//
// `FoundationModels` is weak-linked (`build.rs`): every use sits behind `#available(macOS 26.0, *)`, so the app still
// starts on an older macOS and simply answers "unavailable".

import Foundation
import FoundationModels

/// The answer of `kd_ai_availability`. Mirrors `Availability` in `src/apple_intelligence.rs`.
private enum AvailabilityCode: Int32 {
  case available = 1
  case deviceNotEligible = 2
  case notEnabled = 3
  case modelNotReady = 4
  case unsupportedOS = 5
  case unknown = 6
}

@_cdecl("kd_ai_availability")
public func kd_ai_availability() -> Int32 {
  guard #available(macOS 26.0, *) else { return AvailabilityCode.unsupportedOS.rawValue }
  switch SystemLanguageModel.default.availability {
  case .available:
    return AvailabilityCode.available.rawValue
  case .unavailable(.deviceNotEligible):
    return AvailabilityCode.deviceNotEligible.rawValue
  case .unavailable(.appleIntelligenceNotEnabled):
    return AvailabilityCode.notEnabled.rawValue
  case .unavailable(.modelNotReady):
    return AvailabilityCode.modelNotReady.rawValue
  default:
    return AvailabilityCode.unknown.rawValue
  }
}

@available(macOS 26.0, *)
@Generable
struct SuggestedSteps {
  @Guide(
    description: "Small, concrete steps that together complete the task, in the order they are done. Each step is a short imperative of at most eight words, in the language of the task.",
    .count(3...7)
  )
  var steps: [String]
}

/// The request in the app's language (`de` or `en`). Instructions in the task's language keep the steps in it: English
/// instructions answered a German title in English, and tripped the guardrail on harmless German titles (a tax return)
/// on macOS 27.
private struct Prompt {
  let instructions: String
  let title: String
  let note: String

  static func forLocale(_ locale: String) -> Prompt {
    if locale == "en" {
      return Prompt(
        instructions: "You break a task that feels too big into small, concrete steps. The first step is tiny and easy to start. Write every step in English as a short instruction, without numbers, and do not repeat the task's title.",
        title: "Task",
        note: "Note"
      )
    }
    return Prompt(
      instructions: "Du zerlegst eine Aufgabe, die zu groß wirkt, in kleine, konkrete Schritte. Der erste Schritt ist winzig und leicht anzufangen. Schreibe jeden Schritt auf Deutsch als kurze Aufforderung, ohne Nummern, und wiederhole nicht den Titel der Aufgabe.",
      title: "Aufgabe",
      note: "Notiz"
    )
  }
}

/// Status codes of the callback. Mirrors `SuggestStatus` in `src/apple_intelligence.rs`.
private enum SuggestStatus: Int32 {
  case ok = 0
  case unavailable = 1
  case guardrail = 2
  case failed = 3
}

public typealias KdAiCallback = @convention(c) (UnsafeMutableRawPointer?, Int32, UnsafePointer<CChar>?) -> Void

private func answer(_ callback: KdAiCallback, _ context: UnsafeMutableRawPointer?, _ status: SuggestStatus, _ text: String) {
  text.withCString { callback(context, status.rawValue, $0) }
}

/// Starts one request for the steps of a task. `title`, `note` and `locale` are UTF-8 C strings (the note may be empty,
/// the locale is `de` or `en`). The callback runs exactly once, on a background thread; `context` is passed back
/// unchanged.
@_cdecl("kd_ai_suggest")
public func kd_ai_suggest(
  _ title: UnsafePointer<CChar>,
  _ note: UnsafePointer<CChar>,
  _ locale: UnsafePointer<CChar>,
  _ context: UnsafeMutableRawPointer?,
  _ callback: KdAiCallback
) {
  let taskTitle = String(cString: title)
  let taskNote = String(cString: note)
  let prompt = Prompt.forLocale(String(cString: locale))
  guard #available(macOS 26.0, *) else {
    answer(callback, context, .unavailable, "unavailable")
    return
  }
  guard case .available = SystemLanguageModel.default.availability else {
    answer(callback, context, .unavailable, "unavailable")
    return
  }
  // The pointer crosses into the task as a bit pattern: it is only handed back, never read here.
  let contextBits = UInt(bitPattern: context)
  Task.detached {
    let context = UnsafeMutableRawPointer(bitPattern: contextBits)
    var request = "\(prompt.title): \(taskTitle)"
    if !taskNote.isEmpty {
      request += "\n\(prompt.note): \(taskNote)"
    }
    do {
      let session = LanguageModelSession(instructions: prompt.instructions)
      let response = try await session.respond(to: request, generating: SuggestedSteps.self)
      let data = try JSONEncoder().encode(response.content.steps)
      answer(callback, context, .ok, String(decoding: data, as: UTF8.self))
    } catch let error as LanguageModelSession.GenerationError {
      // macOS 26. macOS 27 throws `LanguageModelError` instead (not in the macOS 26 SDK, so not named here): it lands in
      // the last `catch` as `failed`, which the web side treats like a guardrail answer (one toast).
      switch error {
      case .guardrailViolation, .refusal:
        answer(callback, context, .guardrail, "guardrail")
      case .assetsUnavailable:
        answer(callback, context, .unavailable, "unavailable")
      default:
        answer(callback, context, .failed, "failed")
      }
    } catch {
      answer(callback, context, .failed, "failed")
    }
  }
}
