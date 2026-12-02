//! Framed stdio NDJSON transport bridging `tokio::process` child streams to the ACP protocol client.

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

// The subprocess is spawned by process.rs; two tasks bridge stdin/stdout into the crate's
// line transport. Read-side EOF and write-side failure both surface as stream end, and the
// protocol layer declares the disconnect.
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
        // The Lines sink contract expects lines to carry their own newline: the crate side delivers complete lines without \n.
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

// Line sender: each line written by the protocol layer goes to the write task; a closed peer surfaces as a broken pipe.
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
