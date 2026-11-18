import { useEffect, useRef, useState } from "react";
import { agent } from "./agent/client";
import { applyThreadEvent, isActive } from "./agent/projection";
import type {
  ProviderDescription,
  ProviderStatus,
  Thread,
  ThreadSnapshot,
  TurnStatus,
} from "./agent/types";
import { InteractionCard } from "./features/approval/InteractionCard";
import "./App.css";

const statusNames: Record<TurnStatus, string> = {
  starting: "正在启动",
  running: "正在回复",
  stopping: "正在停止",
  completed: "已完成",
  interrupted: "已停止",
  failed: "执行失败",
};

function App() {
  const [providers, setProviders] = useState<ProviderDescription[]>([]);
  const [threads, setThreads] = useState<Thread[]>([]);
  const [threadId, selectThread] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<ThreadSnapshot | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let live = true;
    Promise.all([agent.providers(), agent.threads()])
      .then(([available, existing]) => {
        if (!live) return;
        setProviders(available);
        setThreads(existing);
        selectThread(existing[0]?.id ?? null);
      })
      .catch((failure) => live && setError(String(failure)));
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    setSnapshot(null);
    if (!threadId) return;
    let live = true;
    const connection = agent.subscribe(threadId, (message) => {
      if (live) setSnapshot((current) => applyThreadEvent(current, message));
    });
    connection.catch((failure) => live && setError(String(failure)));
    return () => {
      live = false;
      connection.then((unsubscribe) => unsubscribe()).catch(() => {});
    };
  }, [threadId]);

  const title =
    snapshot?.thread.id === threadId ? snapshot.thread.title : undefined;
  useEffect(() => {
    if (threadId && title) {
      setThreads((threads) =>
        threads.map((thread) =>
          thread.id === threadId ? { ...thread, title } : thread,
        ),
      );
    }
  }, [threadId, title]);

  function open(id: string | null) {
    setError("");
    selectThread(id);
  }

  const thread = threads.find(({ id }) => id === threadId);
  const provider = providers.find(({ id }) => id === thread?.provider.provider);

  return (
    <main className="app">
      <aside className="sidebar" aria-label="线程">
        <div className="sidebar-head">
          <strong className="brand">
            <img
              src={`${import.meta.env.BASE_URL}doot.svg`}
              width={28}
              height={28}
              alt=""
            />
            Doot
          </strong>
          <button type="button" onClick={() => open(null)}>
            新建线程
          </button>
        </div>
        <nav className="thread-list" aria-label="已保存的线程">
          {threads.map((entry) => (
            <button
              key={entry.id}
              className="thread-link"
              aria-current={entry.id === threadId ? "page" : undefined}
              onClick={() => open(entry.id)}
              type="button"
            >
              <span>{entry.title ?? "新线程"}</span>
              <small title={entry.workspace}>{entry.workspace}</small>
            </button>
          ))}
        </nav>
      </aside>
      <section className="main-panel">
        {error && (
          <div className="error-banner" role="alert">
            {error}
          </div>
        )}
        {!threadId ? (
          <NewThread
            providers={providers}
            onCreated={(thread) => {
              setThreads((threads) => [thread, ...threads]);
              open(thread.id);
            }}
            onError={setError}
          />
        ) : snapshot?.thread.id === threadId ? (
          <Conversation
            key={threadId}
            snapshot={snapshot}
            provider={provider}
            onError={setError}
          />
        ) : (
          <p className="loading" role="status">
            正在读取线程…
          </p>
        )}
      </section>
    </main>
  );
}

function NewThread({
  providers,
  onCreated,
  onError,
}: {
  providers: ProviderDescription[];
  onCreated: (thread: Thread) => void;
  onError: (error: string) => void;
}) {
  const [providerId, setProviderId] = useState("");
  const [workspace, setWorkspace] = useState("");
  const [executablePath, setExecutablePath] = useState("");
  const [serverUrl, setServerUrl] = useState("");
  const [status, setStatus] = useState<ProviderStatus | null>(null);
  const [pending, setPending] = useState(false);
  const provider = providerId || providers[0]?.id || "";
  const supportsServerUrl = providers.find(
    ({ id }) => id === provider,
  )?.supportsServerUrl;
  const url = supportsServerUrl ? serverUrl.trim() : "";
  const settings = {
    provider,
    executablePath: url ? null : executablePath.trim() || null,
    serverUrl: url || null,
  };
  const frozen = pending || !provider;

  async function probe() {
    setPending(true);
    onError("");
    try {
      setStatus(await agent.probe(settings));
    } catch (error) {
      onError(String(error));
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="new-thread">
      <form
        onSubmit={async (event) => {
          event.preventDefault();
          if (frozen) return;
          setPending(true);
          onError("");
          try {
            onCreated(await agent.createThread(workspace.trim(), settings));
          } catch (error) {
            onError(String(error));
          } finally {
            setPending(false);
          }
        }}
      >
        <h1>新建线程</h1>
        <label>
          Agent
          <select
            value={provider}
            disabled={pending}
            onChange={(event) => {
              setProviderId(event.currentTarget.value);
              setStatus(null);
            }}
          >
            {providers.map(({ id, name }) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <label>
          工作目录
          <input
            type="text"
            required
            value={workspace}
            placeholder="输入项目所在目录"
            onChange={(event) => setWorkspace(event.currentTarget.value)}
          />
        </label>
        {supportsServerUrl && (
          <label>
            服务 URL
            <input
              type="url"
              value={serverUrl}
              disabled={pending}
              placeholder="留空时启动本地 CLI"
              onChange={(event) => {
                setServerUrl(event.currentTarget.value);
                setStatus(null);
              }}
            />
          </label>
        )}
        {!url && (
          <label>
            CLI 路径
            <input
              type="text"
              value={executablePath}
              disabled={pending}
              placeholder="留空时使用 PATH"
              onChange={(event) => {
                setExecutablePath(event.currentTarget.value);
                setStatus(null);
              }}
            />
          </label>
        )}
        {status && (
          <p
            className={
              status.status === "available" ? "probe-ok" : "probe-error"
            }
            role="status"
          >
            {status.status === "available" ? status.version : status.reason}
          </p>
        )}
        <div className="actions">
          <button type="button" disabled={frozen} onClick={() => void probe()}>
            检查安装
          </button>
          <button className="primary" type="submit" disabled={frozen}>
            创建线程
          </button>
        </div>
      </form>
    </div>
  );
}

function Conversation({
  snapshot,
  provider,
  onError,
}: {
  snapshot: ThreadSnapshot;
  provider?: ProviderDescription;
  onError: (error: string) => void;
}) {
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const transcript = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const { thread, turns, requests } = snapshot;
  const active = turns.find((turn) => isActive(turn.status));

  // biome-ignore lint/correctness/useExhaustiveDependencies(snapshot.seq): seq 是每次线程事件的触发器，用于滚动到底部，不是被依赖的值
  useEffect(() => {
    if (following.current && transcript.current) {
      transcript.current.scrollTop = transcript.current.scrollHeight;
    }
  }, [snapshot.seq]);

  return (
    <>
      <header className="conversation-head">
        <div>
          <h1>{thread.title ?? "新线程"}</h1>
          <p className="workspace" title={thread.workspace}>
            {thread.workspace}
          </p>
        </div>
        <span className="provider-name">
          {provider?.name ?? thread.provider.provider}
        </span>
      </header>
      <div
        ref={transcript}
        className="transcript"
        onScroll={(event) => {
          const { scrollTop, scrollHeight, clientHeight } = event.currentTarget;
          following.current = scrollHeight - scrollTop - clientHeight < 56;
        }}
      >
        {turns.map((turn) => (
          <article className="turn" key={turn.id}>
            <p className="user-message">{turn.prompt}</p>
            {turn.response && <p className="agent-message">{turn.response}</p>}
            {turn.status !== "completed" && (
              <p
                className={
                  turn.status === "failed"
                    ? "turn-state probe-error"
                    : "turn-state"
                }
                role="status"
              >
                {turn.error ?? statusNames[turn.status]}
              </p>
            )}
            {requests
              .filter((request) => request.turnId === turn.id)
              .map((request) => (
                <InteractionCard
                  key={request.id}
                  request={request}
                  onReply={(reply) =>
                    agent
                      .respond(thread.id, request.id, reply)
                      .catch((failure) => onError(String(failure)))
                  }
                />
              ))}
          </article>
        ))}
      </div>
      <form
        className="composer"
        onSubmit={async (event) => {
          event.preventDefault();
          if (sending || active || !draft.trim()) return;
          setSending(true);
          onError("");
          try {
            await agent.send(thread.id, crypto.randomUUID(), draft);
            setDraft("");
          } catch (error) {
            onError(String(error));
          } finally {
            setSending(false);
          }
        }}
      >
        <textarea
          rows={3}
          aria-label="发送给 Agent 的消息"
          placeholder="输入消息"
          value={draft}
          onChange={(event) => setDraft(event.currentTarget.value)}
        />
        <div className="actions">
          {active && provider?.capabilities.interrupt && (
            <button
              type="button"
              disabled={active.status === "stopping"}
              onClick={() =>
                agent
                  .interrupt(thread.id, active.id)
                  .catch((failure) => onError(String(failure)))
              }
            >
              停止
            </button>
          )}
          <button
            className="primary"
            type="submit"
            disabled={!!active || sending || !draft.trim()}
          >
            发送
          </button>
        </div>
      </form>
    </>
  );
}

export default App;
