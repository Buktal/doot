// 轮次状态机骨架：文本块累积与权威全文对账、待决交互登记、
// TurnStarted 单次语义与终态唯一规则，供原生适配器复用。
use std::collections::HashMap;

use uuid::Uuid;

use super::ProviderEvent;
use crate::model::TurnStatus;

// 原生侧报告的本轮结果事实；终态由 TurnDriver 的唯一规则裁决。
pub enum NativeOutcome {
    Completed,
    Interrupted,
    Failed(String),
}

// 终态唯一规则：停止中一律 Interrupted，其次按原生事实的失败/中断/完成。
pub fn terminal_status(stopping: bool, outcome: NativeOutcome) -> (TurnStatus, Option<String>) {
    if stopping {
        return (TurnStatus::Interrupted, None);
    }
    match outcome {
        NativeOutcome::Failed(error) => (TurnStatus::Failed, Some(error)),
        NativeOutcome::Interrupted => (TurnStatus::Interrupted, None),
        NativeOutcome::Completed => (TurnStatus::Completed, None),
    }
}

pub struct TurnDriver<P> {
    id: Uuid,
    stopping: bool,
    started: bool,
    blocks: HashMap<String, String>,
    requests: HashMap<Uuid, P>,
}

impl<P> TurnDriver<P> {
    // 以 Doot 轮次 ID 建立空骨架。
    pub fn new(id: Uuid) -> Self {
        Self {
            id,
            stopping: false,
            started: false,
            blocks: HashMap::new(),
            requests: HashMap::new(),
        }
    }

    pub fn id(&self) -> Uuid {
        self.id
    }

    // 标记停止中并返回是否为首次标记。
    pub fn mark_stopping(&mut self) -> bool {
        let first = !self.stopping;
        self.stopping = true;
        first
    }

    pub fn is_stopping(&self) -> bool {
        self.stopping
    }

    // 首个实际输出时发出 TurnStarted，重复调用不再发。
    pub fn mark_started(&mut self) -> Option<ProviderEvent> {
        if self.started {
            return None;
        }
        self.started = true;
        Some(ProviderEvent::TurnStarted { turn_id: self.id })
    }

    pub fn has_started(&self) -> bool {
        self.started
    }

    // delta=true 追加增量；false 按权威全文与已累积部分对账，只补发缺失尾部，
    // 原生端改写而非追加时丢弃。返回待下发的 TextDelta。
    pub fn push_text(&mut self, key: &str, text: &str, delta: bool) -> Option<ProviderEvent> {
        let seen = self.blocks.entry(key.to_string()).or_default();
        let text = if delta {
            text
        } else {
            text.strip_prefix(seen.as_str()).unwrap_or("")
        };
        if text.is_empty() {
            return None;
        }
        seen.push_str(text);
        Some(ProviderEvent::TextDelta {
            turn_id: self.id,
            text: text.to_string(),
        })
    }

    // 清空全部文本块累积（新一轮 assistant 消息开始时）。
    pub fn clear_text(&mut self) {
        self.blocks.clear();
    }

    // 登记待决交互的适配器侧负载。
    pub fn open_request(&mut self, id: Uuid, payload: P) {
        self.requests.insert(id, payload);
    }

    // 取走并注销待决交互。
    pub fn take_request(&mut self, id: Uuid) -> Option<P> {
        self.requests.remove(&id)
    }

    // 按负载特征查找待决交互的 Doot 侧 ID。
    pub fn find_request_where(&self, predicate: impl Fn(&P) -> bool) -> Option<Uuid> {
        self.requests
            .iter()
            .find(|(_, payload)| predicate(payload))
            .map(|(id, _)| *id)
    }

    // 按终态唯一规则裁决并生成 TurnFinished；待决交互随骨架一并清空。
    pub fn finish(self, outcome: NativeOutcome) -> ProviderEvent {
        let (status, error) = terminal_status(self.stopping, outcome);
        ProviderEvent::TurnFinished {
            turn_id: self.id,
            status,
            error,
        }
    }
}
