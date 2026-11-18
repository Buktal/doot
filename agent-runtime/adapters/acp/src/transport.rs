use std::{
    io,
    pin::Pin,
    task::{Context, Poll},
};

use agent_client_protocol::{Client, ConnectTo, Lines};
use futures::{Sink, channel::mpsc};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{ChildStdin, ChildStdout},
    sync::mpsc::unbounded_channel,
};

// 子进程由 process.rs 启动，stdin/stdout 经两个 task 桥接为 crate 的行传输；
// 读侧 EOF 或写侧失败都表现为流结束，由协议层判定断连。
pub fn bridge(stdin: ChildStdin, stdout: ChildStdout) -> impl ConnectTo<Client> {
    let (incoming_tx, incoming_rx) = mpsc::unbounded();
    tokio::spawn(async move {
        let mut lines = BufReader::new(stdout).lines();
        loop {
            match lines.next_line().await {
                Ok(Some(line)) => {
                    if incoming_tx.unbounded_send(Ok(line)).is_err() {
                        break;
                    }
                }
                Ok(None) => break,
                Err(error) => {
                    let _ = incoming_tx.unbounded_send(Err(error));
                    break;
                }
            }
        }
    });

    let (outgoing_tx, mut outgoing_rx) = unbounded_channel::<String>();
    tokio::spawn(async move {
        let mut stdin = stdin;
        // Lines 的 sink 契约要求自带换行：crate 侧送来的是不含 \n 的完整行。
        while let Some(line) = outgoing_rx.recv().await {
            let mut frame = line.into_bytes();
            frame.push(b'\n');
            let wrote = stdin.write_all(&frame).await.is_ok() && stdin.flush().await.is_ok();
            if !wrote {
                break;
            }
        }
    });

    Lines::new(Box::pin(LineSink(outgoing_tx)), Box::pin(incoming_rx))
}

// 行发送端：协议层写入的每行交给写 task；对端关闭视为管道破裂。
struct LineSink(tokio::sync::mpsc::UnboundedSender<String>);

impl Sink<String> for LineSink {
    type Error = io::Error;

    fn poll_ready(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Poll::Ready(Ok(()))
    }

    fn start_send(self: Pin<&mut Self>, item: String) -> io::Result<()> {
        self.get_mut()
            .0
            .send(item)
            .map_err(|_| io::Error::from(io::ErrorKind::BrokenPipe))
    }

    fn poll_flush(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Poll::Ready(Ok(()))
    }

    fn poll_close(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Poll::Ready(Ok(()))
    }
}
