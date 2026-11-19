// 适配器共用支撑：CLI 发现与进程监管（process）、会话共享辅助（session）、轮次状态机骨架（turn）。
// 仅服务于协议适配器，编排核心不得依赖本 crate。
pub mod process;
pub mod session;
pub mod turn;
