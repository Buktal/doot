// 内置适配器装配 crate：catalog 集中选择与声明，宿主以资源路径换取适配器集合。
pub mod catalog;

pub use catalog::{ACP_AGENTS, builtin_adapters};
