import { useEffect, useState, useSyncExternalStore, type FormEvent } from "react";
import { device, setDeviceAdapter } from "../lib/api";
import { confirmDiscard } from "../lib/unsavedChanges";
import { Editor } from "./engine";
import { canEdit, savedDevice, removeCopy } from "./storage";

export function Unlock({ onOpen, online, skip }: { onOpen: () => void; online: boolean; skip: () => void }) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function open(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const password = String(new FormData(event.currentTarget).get("password"));
    setBusy(true);
    try {
      await Editor.start(password);
      onOpen();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }
  return (
    <main className="browser-home loading-screen startup-home">
      <form className="hp-card device-unlock" onSubmit={open}>
        <h1>Unlock saved dashboard</h1>
        <p>
          {online
            ? "Connected. Unlock this device to sync your edits."
            : "Server unavailable. Your edits will stay on this device until you reconnect."}
        </p>
        <label>
          Offline password
          <input type="password" autoComplete="off" name="password" required />
        </label>
        {error && <p role="alert">{error}</p>}
        <button className="primary-button" disabled={busy}>
          Unlock dashboard
        </button>
        {online && (
          <button type="button" disabled={busy} onClick={skip}>
            Use server only
          </button>
        )}
        {!online && (
          <button type="button" disabled={busy} onClick={() => location.reload()}>
            Retry connection
          </button>
        )}
      </form>
    </main>
  );
}

function Saved({ editor }: { editor: Editor }) {
  const state = useSyncExternalStore(editor.subscribe, editor.getNotice);
  const [size, setSize] = useState("");
  useEffect(() => {
    void editor.vault
      .size()
      .then((bytes) => setSize((bytes / 1048576).toFixed(2) + " MiB"))
      .catch(() => setSize("Unavailable"));
  }, [editor, state.pending]);
  return (
    <>
      <p role="status">
        Offline ready · {state.pending} pending · {size}
      </p>
      <p>Last sync {new Date(state.last).toLocaleString()}</p>
      <button type="button" disabled={state.busy} onClick={() => void editor.sync(true)}>
        Sync now
      </button>
      <button
        type="button"
        onClick={() => {
          if (confirmDiscard()) location.reload();
        }}
      >
        Lock saved copy
      </button>
    </>
  );
}
export function Enrollment({ activate }: { activate: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const editor = device instanceof Editor ? device : null;
  async function enable(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const password = String(data.get("password"));
    if (password.trim().length < 12 || password !== data.get("repeat"))
      return setError("Enter the same password twice, using at least 12 characters.");
    setBusy(true);
    setError("");
    try {
      await Editor.start(password, true);
      form.reset();
      activate();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function remove() {
    if (
      !confirmDiscard() ||
      !window.confirm(
        "Delete this browser’s saved dashboard and ALL unsynced changes? This cannot be undone.",
      )
    )
      return;
    try {
      setDeviceAdapter();
      // Resolving the lock callback only schedules its release. Wait until
      // the browser has released this tab before testing for another writer.
      await editor?.vault.released;
      await removeCopy();
      location.reload();
    } catch (e) {
      setError((e as Error).message);
    }
  }
  return (
    <section className="hp-card device-options">
      <h3>Dashboard on this device</h3>
      {savedDevice() ? (
        <>
          {editor ? <Saved editor={editor} /> : <p>Reload to unlock your saved dashboard.</p>}
          <button type="button" onClick={() => void remove()}>
            Remove dashboard from this device
          </button>
        </>
      ) : canEdit() ? (
        <form onSubmit={enable}>
          <p>
            Save both workspaces, including notes, trash, service addresses, monitoring history, integration
            summaries and settings in this browser. Unlock it after reopening. Edits sync while the site is
            open.
          </p>
          <p>
            Use a separate offline password of at least 12 characters. Clearing site data or losing this
            password can lose unsynced edits. Signing out locks this copy.
          </p>
          {location.protocol === "http:" && (
            <p>HTTP traffic is unencrypted. Use only on a trusted network or VPN.</p>
          )}
          <label>
            Offline password
            <input type="password" required autoComplete="new-password" name="password" minLength={12} />
          </label>
          <label>
            Confirm offline password
            <input type="password" required autoComplete="new-password" name="repeat" minLength={12} />
          </label>
          <button className="primary-button" disabled={busy}>
            {busy ? "Saving offline files…" : "Save dashboard on this device"}
          </button>
        </form>
      ) : (
        <p>
          Open over HTTPS with browser storage enabled, or use a trusted Firefox host exception for HTTP.
          Offline editing needs a secure browser context, storage and service workers.
        </p>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}

function Indicator({ editor }: { editor: Editor }) {
  const n = useSyncExternalStore(editor.subscribe, editor.getNotice);
  const issue = n.conflicts?.length || n.error;
  const label = n.conflicts?.length
    ? "Conflict · Review changes"
    : n.error
      ? "Sync paused"
      : !n.connected
        ? "Offline · Saved locally"
        : n.busy && n.pending
          ? "Syncing"
          : n.pending
            ? "Saved locally"
            : "Synced";
  const [expanded, setExpanded] = useState(false);
  return (
    <div className="device-sync">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        className="device-state"
        data-state={issue ? "issue" : n.connected ? "online" : "offline"}
      >
        <span role="status">
          {label}
          {n.pending ? " · " + n.pending + " pending" : ""}
        </span>
      </button>
      {(expanded || issue) && (
        <section className="hp-card sync-detail" aria-label="Dashboard sync">
          <strong>Last sync {new Date(n.last).toLocaleString()}</strong>
          {!n.connected && <p>Showing saved readings. Reconnect to update live services.</p>}
          {n.error && <p role="alert">{n.error}</p>}
          {n.action && issue && <p>Pending edit · {n.action}</p>}
          {n.conflicts?.map((c, i) => (
            <details key={i}>
              <summary>{c.field}</summary>
              <strong>This device</strong>
              <pre>{JSON.stringify(c.local, null, 2) ?? "Deleted"}</pre>
              <strong>Server</strong>
              <pre>{JSON.stringify(c.server, null, 2) ?? "Deleted"}</pre>
            </details>
          ))}
          <div className="hp-actions">
            {n.conflicts ? (
              <button disabled={n.busy} onClick={() => void editor.sync(true, "local")}>
                Keep my edits
              </button>
            ) : (
              <button disabled={n.busy} onClick={() => void editor.sync(true)}>
                Sync now
              </button>
            )}
            {issue && n.action && (
              <button
                disabled={n.busy}
                onClick={() => {
                  if (confirm("Discard this pending edit and use the server version?"))
                    void editor.sync(true, "server");
                }}
              >
                Use server version
              </button>
            )}
            {expanded && <button onClick={() => setExpanded(false)}>Close</button>}
          </div>
        </section>
      )}
    </div>
  );
}
export default function SyncStatus() {
  return device instanceof Editor ? <Indicator editor={device} /> : null;
}
