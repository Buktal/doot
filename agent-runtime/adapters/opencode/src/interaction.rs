use std::collections::BTreeMap;

use reqwest::Method;
use serde_json::{Value, json};

use super::http::{Endpoint, Generation};
use doot_adapter_support::session;
use doot_provider_api::{
    Interaction, InteractionOption, InteractionReply, Question, QuestionAnswer,
};

pub(super) struct PendingRequest {
    pub id: String,
    kind: Kind,
}

enum Kind {
    Permission,
    Question(Vec<Question>),
}

pub(super) fn decode(
    event: &str,
    data: &Value,
    generation: Generation,
) -> Option<(Interaction, PendingRequest)> {
    if event == "permission.asked" {
        let id = data["id"].as_str()?.into();
        let (action, resources) = match generation {
            Generation::V1 => (&data["permission"], &data["patterns"]),
            Generation::V2 => (&data["action"], &data["resources"]),
        };
        let detail = resources
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect::<Vec<_>>()
            .join("\n");
        let interaction = Interaction::Approval {
            title: action.as_str().unwrap_or("工具调用").into(),
            detail,
            options: vec![
                session::option("once", "允许一次", None),
                session::option("reject", "拒绝", None),
            ],
        };
        return Some((
            interaction,
            PendingRequest {
                id,
                kind: Kind::Permission,
            },
        ));
    }
    let (id, questions) = match generation {
        Generation::V1 => {
            let id = data["id"].as_str()?;
            let questions = data["questions"]
                .as_array()?
                .iter()
                .enumerate()
                .map(|(index, item)| {
                    Some(Question {
                        id: index.to_string(),
                        prompt: item["question"].as_str()?.into(),
                        options: options(&item["options"], "label"),
                        multiple: item["multiple"].as_bool().unwrap_or(false),
                        allows_text: item["custom"].as_bool().unwrap_or(true),
                        sensitive: false,
                    })
                })
                .collect::<Option<Vec<_>>>()?;
            (id, questions)
        }
        Generation::V2 => {
            let form = &data["form"];
            let id = form["id"].as_str()?;
            let questions = form["fields"]
                .as_array()?
                .iter()
                .map(|item| {
                    let choices = options(&item["options"], "value");
                    Some(Question {
                        id: item["key"].as_str()?.into(),
                        prompt: item["description"]
                            .as_str()
                            .or_else(|| item["title"].as_str())?
                            .into(),
                        allows_text: item["custom"].as_bool().unwrap_or(choices.is_empty()),
                        options: choices,
                        multiple: item["type"] == "array" || item["multiple"] == true,
                        sensitive: false,
                    })
                })
                .collect::<Option<Vec<_>>>()?;
            (id, questions)
        }
    };
    if questions.is_empty() {
        return None;
    }
    Some((
        Interaction::Question {
            questions: questions.clone(),
        },
        PendingRequest {
            id: id.into(),
            kind: Kind::Question(questions),
        },
    ))
}

fn options(value: &Value, id: &str) -> Vec<InteractionOption> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|choice| {
            Some(session::option(
                choice[id].as_str()?,
                choice["label"].as_str()?,
                choice["description"].as_str(),
            ))
        })
        .collect()
}

pub(super) async fn reply(
    api: &Endpoint,
    session: &str,
    generation: Generation,
    request: PendingRequest,
    reply: InteractionReply,
) -> Result<(), String> {
    let id = request.id.as_str();
    let (method, path, body) = match request.kind {
        Kind::Permission => {
            let choice = match reply {
                InteractionReply::Choose { option_id } => option_id,
                _ => "reject".into(),
            };
            match generation {
                Generation::V1 => (
                    Method::POST,
                    vec!["permission", id, "reply"],
                    Some(json!({ "reply": choice })),
                ),
                Generation::V2 => (
                    Method::POST,
                    vec!["api", "session", session, "permission", id, "reply"],
                    Some(json!({ "decision": choice })),
                ),
            }
        }
        Kind::Question(questions) => match (generation, reply) {
            (Generation::V1, InteractionReply::Answer { mut answers }) => {
                let answers = questions
                    .into_iter()
                    .map(|question| selected(answers.remove(&question.id)))
                    .collect::<Vec<_>>();
                (
                    Method::POST,
                    vec!["question", id, "reply"],
                    Some(json!({ "answers": answers })),
                )
            }
            (Generation::V1, _) => (Method::POST, vec!["question", id, "reject"], None),
            (Generation::V2, InteractionReply::Answer { mut answers }) => {
                let answer = questions
                    .into_iter()
                    .filter_map(|question| {
                        let id = question.id;
                        let values = selected(answers.remove(&id));
                        let value = if question.multiple {
                            json!(values)
                        } else {
                            json!(values.into_iter().next()?)
                        };
                        Some((id, value))
                    })
                    .collect::<BTreeMap<_, _>>();
                (
                    Method::POST,
                    vec!["api", "session", session, "form", id, "reply"],
                    Some(json!({ "answer": answer })),
                )
            }
            (Generation::V2, _) => (
                Method::DELETE,
                vec!["api", "session", session, "form", id],
                None,
            ),
        },
    };
    api.call(method, &path, body).await?;
    Ok(())
}

fn selected(answer: Option<QuestionAnswer>) -> Vec<String> {
    match answer {
        Some(QuestionAnswer::Choices { option_ids }) => option_ids,
        Some(QuestionAnswer::Text { text }) => vec![text],
        None => Vec::new(),
    }
}
