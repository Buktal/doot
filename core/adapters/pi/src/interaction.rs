// Mapping between Pi extension UI requests and unified interaction requests.
use serde_json::{Value, json};

use doot_adapter_support::session;
use doot_provider_api::{Interaction, InteractionReply, Question, QuestionAnswer};

pub(super) fn is_interactive(event: &Value) -> bool {
    event["id"].is_string()
        && matches!(
            event["method"].as_str(),
            Some("confirm" | "select" | "input" | "editor")
        )
}

pub(super) fn decode(event: &Value) -> Interaction {
    let title = event["title"].as_str().unwrap_or("Pi 需要你的回答");
    let detail = event["message"].as_str().unwrap_or_default();
    if event["method"] == "confirm" {
        return Interaction::Approval {
            title: title.into(),
            detail: detail.into(),
            options: vec![
                session::option("allow", "允许", None),
                session::option("deny", "拒绝", None),
            ],
        };
    }
    let choices = event["options"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(|label| session::option(label, label, None))
        .collect();
    Interaction::Question {
        questions: vec![Question {
            id: "answer".into(),
            prompt: title.into(),
            options: choices,
            multiple: false,
            allows_text: event["method"] != "select",
            sensitive: false,
        }],
    }
}

pub(super) fn cancel(id: &Value) -> Value {
    json!({ "type": "extension_ui_response", "id": id, "cancelled": true })
}

pub(super) fn response(id: &Value, reply: InteractionReply) -> Value {
    let mut response = match reply {
        InteractionReply::Choose { option_id } => json!({ "confirmed": option_id == "allow" }),
        InteractionReply::Answer { mut answers } => {
            let value = match answers.remove("answer") {
                Some(QuestionAnswer::Choices { option_ids }) => option_ids.into_iter().next(),
                Some(QuestionAnswer::Text { text }) => Some(text),
                None => None,
            };
            value
                .map(|value| json!({ "value": value }))
                .unwrap_or(json!({ "cancelled": true }))
        }
        InteractionReply::Dismiss => json!({ "cancelled": true }),
    };
    response["type"] = "extension_ui_response".into();
    response["id"] = id.clone();
    response
}
