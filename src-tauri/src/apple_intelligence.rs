//! Apple Intelligence bridge (#948): "Unterteilen" in the carried-over question asks the on-device model for a few
//! small steps of a task, which the web side adds as sub tasks.
//!
//! Foundation Models has a Swift API only, so `build.rs` compiles `swift/AppleIntelligence.swift` into a static
//! library when the macOS SDK has the framework and sets `cfg(kd_foundation_models)` (issue #948, D1). Without it
//! (another OS, an older Xcode, `KANDO_NO_APPLE_INTELLIGENCE`) the same commands exist and answer "unavailable".
//!
//! - `ai_subtasks_available` reads the model's state; it never blocks and never prompts.
//! - `ai_subtasks_suggest` sends one request with the task's title and note and answers the step titles (trimmed,
//!   empty and repeated ones dropped, at most [`MAX_STEPS`]) or a fixed typed error. It gives up after
//!   [`SUGGEST_TIMEOUT`] (`timeout`).
//!
//! The answer is never written anywhere here: the web side adds the rows through its one sub task writer.

use std::time::Duration;

use serde::Serialize;

/// The longest a suggestion may take before the command answers `timeout`.
pub const SUGGEST_TIMEOUT: Duration = Duration::from_secs(30);
/// The most steps the command answers (the model is asked for 3 to 7).
pub const MAX_STEPS: usize = 7;
/// The note is cut to this many characters before it reaches the model.
pub const MAX_NOTE_CHARS: usize = 1000;
/// A title longer than this is cut too (the model's context is small).
pub const MAX_TITLE_CHARS: usize = 300;

/// The model's state. Mirrors `AppleIntelligenceAvailability` in `lib/appleIntelligence.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Availability {
  Available,
  DeviceNotEligible,
  NotEnabled,
  ModelNotReady,
  /// The OS has no Foundation Models, or this build has no bridge.
  Unsupported,
  Unknown,
}

impl Availability {
  #[cfg_attr(not(kd_foundation_models), allow(dead_code))]
  fn from_code(code: i32) -> Self {
    match code {
      1 => Self::Available,
      2 => Self::DeviceNotEligible,
      3 => Self::NotEnabled,
      4 => Self::ModelNotReady,
      5 => Self::Unsupported,
      _ => Self::Unknown,
    }
  }
}

/// The typed errors of `ai_subtasks_suggest`. Mirrors `AppleIntelligenceErrorName` in `lib/appleIntelligence.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum SuggestError {
  /// No model here (not eligible, switched off, not ready, no bridge).
  Unavailable,
  /// The model refused the task (guardrail).
  Guardrail,
  Timeout,
  /// The model answered no usable step.
  Empty,
  InvalidRequest,
  Failed,
}

/// The step titles a raw model answer gives: trimmed, list marks and one closing full stop cut (the model writes
/// sentences, a sub task is a title), empty and repeated ones (ignoring case) left out, at most [`MAX_STEPS`].
pub fn clean_steps(raw: &[String]) -> Vec<String> {
  let mut seen = std::collections::HashSet::new();
  let mut steps = Vec::new();
  for entry in raw {
    let title = entry
      .trim()
      .trim_start_matches(|c: char| c == '-' || c == '*' || c == '•' || c.is_whitespace())
      .trim();
    let title = title.strip_suffix('.').filter(|rest| !rest.ends_with('.')).unwrap_or(title).trim_end();
    if title.is_empty() || !seen.insert(title.to_lowercase()) {
      continue;
    }
    steps.push(title.to_string());
    if steps.len() == MAX_STEPS {
      break;
    }
  }
  steps
}

fn cut(text: &str, max: usize) -> String {
  text.trim().chars().take(max).collect()
}

/// The language of the request: `en` for English, else German (the app's default).
pub fn request_locale(locale: Option<&str>) -> &'static str {
  match locale {
    Some(tag) if tag.to_ascii_lowercase().starts_with("en") => "en",
    _ => "de",
  }
}

/// The text the request sends: the title (required) and the note, both cut; a NUL makes the request invalid.
pub fn request_text(title: &str, note: Option<&str>) -> Result<(String, String), SuggestError> {
  let title = cut(title, MAX_TITLE_CHARS);
  let note = cut(note.unwrap_or(""), MAX_NOTE_CHARS);
  if title.is_empty() || title.contains('\0') || note.contains('\0') {
    return Err(SuggestError::InvalidRequest);
  }
  Ok((title, note))
}

#[cfg(kd_foundation_models)]
mod bridge {
  use std::ffi::{c_char, c_void, CStr, CString};

  use tokio::sync::oneshot;

  use super::{clean_steps, SuggestError};

  type Callback = extern "C" fn(*mut c_void, i32, *const c_char);

  extern "C" {
    fn kd_ai_availability() -> i32;
    fn kd_ai_suggest(title: *const c_char, note: *const c_char, locale: *const c_char, context: *mut c_void, callback: Callback);
  }

  pub fn availability_code() -> i32 {
    // SAFETY: no arguments; the Swift side only reads the model's state.
    unsafe { kd_ai_availability() }
  }

  type Answer = Result<Vec<String>, SuggestError>;

  /// Swift calls this exactly once per request, on a thread of its own; `context` is the boxed sender.
  extern "C" fn on_answer(context: *mut c_void, status: i32, text: *const c_char) {
    if context.is_null() {
      return;
    }
    // SAFETY: `context` is the `Box<oneshot::Sender>` leaked in `suggest`, handed back exactly once.
    let sender = unsafe { Box::from_raw(context as *mut oneshot::Sender<Answer>) };
    let body = if text.is_null() {
      String::new()
    } else {
      // SAFETY: Swift passes a NUL-terminated UTF-8 string that lives for this call.
      unsafe { CStr::from_ptr(text) }.to_string_lossy().into_owned()
    };
    let answer = match status {
      0 => match serde_json::from_str::<Vec<String>>(&body) {
        Ok(raw) => {
          let steps = clean_steps(&raw);
          if steps.is_empty() {
            Err(SuggestError::Empty)
          } else {
            Ok(steps)
          }
        }
        Err(_) => Err(SuggestError::Failed),
      },
      1 => Err(SuggestError::Unavailable),
      2 => Err(SuggestError::Guardrail),
      _ => Err(SuggestError::Failed),
    };
    // The receiver is gone after a timeout: the late answer is dropped.
    let _ = sender.send(answer);
  }

  pub async fn suggest(title: &str, note: &str, locale: &str) -> Answer {
    let title = CString::new(title).map_err(|_| SuggestError::InvalidRequest)?;
    let note = CString::new(note).map_err(|_| SuggestError::InvalidRequest)?;
    let locale = CString::new(locale).map_err(|_| SuggestError::InvalidRequest)?;
    let (sender, receiver) = oneshot::channel::<Answer>();
    let context = Box::into_raw(Box::new(sender)) as *mut c_void;
    // SAFETY: both strings live until the call returns (Swift copies them before it returns); `context` is consumed
    // by `on_answer`, which Swift calls exactly once.
    unsafe { kd_ai_suggest(title.as_ptr(), note.as_ptr(), locale.as_ptr(), context, on_answer) };
    match tokio::time::timeout(super::SUGGEST_TIMEOUT, receiver).await {
      Ok(Ok(answer)) => answer,
      Ok(Err(_)) => Err(SuggestError::Failed),
      Err(_) => Err(SuggestError::Timeout),
    }
  }
}

/// The model's state on this Mac.
#[tauri::command]
pub fn ai_subtasks_available() -> Availability {
  #[cfg(kd_foundation_models)]
  {
    Availability::from_code(bridge::availability_code())
  }
  #[cfg(not(kd_foundation_models))]
  {
    Availability::Unsupported
  }
}

/// Small steps for a task, suggested by the on-device model, in the app's language (`locale`: `de` or `en`).
#[tauri::command]
pub async fn ai_subtasks_suggest(title: String, note: Option<String>, locale: Option<String>) -> Result<Vec<String>, SuggestError> {
  let (title, note) = request_text(&title, note.as_deref())?;
  let locale = request_locale(locale.as_deref());
  #[cfg(kd_foundation_models)]
  {
    bridge::suggest(&title, &note, locale).await
  }
  #[cfg(not(kd_foundation_models))]
  {
    let _ = (title, note, locale);
    Err(SuggestError::Unavailable)
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  fn strings(items: &[&str]) -> Vec<String> {
    items.iter().map(|item| item.to_string()).collect()
  }

  #[test]
  fn clean_steps_trims_drops_empty_and_repeated() {
    let raw = strings(&["  Unterlagen sammeln ", "", "- Formular öffnen.", "unterlagen sammeln.", "   ", "Warten..."]);
    assert_eq!(clean_steps(&raw), strings(&["Unterlagen sammeln", "Formular öffnen", "Warten..."]));
  }

  #[test]
  fn request_locale_is_english_or_german() {
    assert_eq!(request_locale(Some("en")), "en");
    assert_eq!(request_locale(Some("en-US")), "en");
    assert_eq!(request_locale(Some("de")), "de");
    assert_eq!(request_locale(Some("fr")), "de");
    assert_eq!(request_locale(None), "de");
  }

  #[test]
  fn clean_steps_keeps_at_most_seven() {
    let raw: Vec<String> = (1..=10).map(|n| format!("Schritt {n}")).collect();
    assert_eq!(clean_steps(&raw).len(), MAX_STEPS);
  }

  #[test]
  fn request_text_cuts_and_refuses_bad_input() {
    let long_note = "x".repeat(MAX_NOTE_CHARS + 50);
    let (title, note) = request_text("  Steuer  ", Some(&long_note)).unwrap();
    assert_eq!(title, "Steuer");
    assert_eq!(note.chars().count(), MAX_NOTE_CHARS);
    assert_eq!(request_text("   ", None), Err(SuggestError::InvalidRequest));
    assert_eq!(request_text("a\0b", None), Err(SuggestError::InvalidRequest));
  }

  #[test]
  fn errors_serialize_to_the_web_names() {
    assert_eq!(serde_json::to_string(&SuggestError::InvalidRequest).unwrap(), "\"invalid-request\"");
    assert_eq!(serde_json::to_string(&Availability::ModelNotReady).unwrap(), "\"model-not-ready\"");
  }

  /// Calls the real model on this Mac (needs Apple Intelligence switched on): `cargo test --lib apple_intelligence -- --ignored`.
  #[cfg(kd_foundation_models)]
  #[test]
  #[ignore]
  fn real_model_suggests_steps() {
    println!("availability: {:?}", ai_subtasks_available());
    let runtime = tokio::runtime::Builder::new_multi_thread().enable_time().build().unwrap();
    for (title, locale) in [("Steuererklärung 2025 machen", "de"), ("Bewerbung schreiben", "de"), ("Clean the garage", "en")] {
      let steps = runtime.block_on(ai_subtasks_suggest(title.into(), None, Some(locale.into()))).unwrap();
      println!("{title}: {steps:?}");
      assert!((1..=MAX_STEPS).contains(&steps.len()));
    }
  }
}
