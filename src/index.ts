import { Plugin } from "@opencode/plugin";
import {
  formatListResult,
  formatNotebookHeader,
  formatPromptResult,
  formatStatusResult,
  getSessionStatus,
  listSessions,
  loadNotebookHints,
  oneLine,
  promptSession,
  refreshNotebook,
  renderNotebookMarkdown,
  setProjectNote,
  setSessionNote,
  showNotebook,
  type SessionsPluginOptions,
} from "./core.ts";
import { createWatcherForContext, resolveWatcherOptions } from "./watcher.ts";

const NOTEBOOK_ACTIONS = ["show", "refresh", "set_session", "set_project"] as const;
type NotebookAction = (typeof NOTEBOOK_ACTIONS)[number];

function parseNotebookAction(raw: unknown): NotebookAction {
  const action = oneLine(raw) || "show";
  if ((NOTEBOOK_ACTIONS as readonly string[]).includes(action)) return action as NotebookAction;
  throw new Error(`unknown action: "${action}" (expected ${NOTEBOOK_ACTIONS.join(" | ")})`);
}

/**
 * OpenCode plugin: session delegator (`sessions_*` tools) + project/session notebook.
 * Lists sessions from the OpenCode SQLite DB (`session_v2`) with `ctx.session.list` fallback,
 * sends prompts into existing sessions via `ctx.session.prompt`, and keeps a persistent
 * "who is doing what" notebook in `<project>/.tools/sessions-notebook.{json,md}`.
 */
export default Plugin.define({
  id: "opencode-sessions-plugin",
  async setup(ctx) {
    const options = ((ctx.options ?? {}) as SessionsPluginOptions) ?? {};
    const watcherCfg = resolveWatcherOptions(options);
    const watcher = watcherCfg.notifyOnComplete ? createWatcherForContext(ctx as any, options) : undefined;
    watcher?.resume();

    const tools = await ctx.tool.transform((editor) => {
      editor.namespace({
        name: "sessions",
        description:
          "Delegate prompts to other OpenCode sessions and keep a project/session notebook (who is doing what)",
      });

      editor.add({
        name: "list",
        description:
          "List OpenCode sessions (top-level, non-archived) with id, updated time, directory and title, newest first. " +
          "Reads the OpenCode SQLite DB session_v2 first (override with plugin option sessionsDb or OPENCODE_DATA_DIR/XDG_DATA_HOME) " +
          "and falls back to ctx.session.list. Filters: dir (case-insensitive directory substring; ~ expanded), " +
          "title (case-insensitive title substring). limit default 20, max 100. " +
          "Sessions annotated in the project notebook show [role: ...; note: ...]. " +
          "Numbering matches title-match pick indexes for sessions_prompt.",
        input: {
          type: "object",
          properties: {
            dir: {
              type: "string",
              description: "Directory substring filter, case-insensitive (e.g. /home/me/Workplace or Assistant); ~ is expanded",
            },
            title: { type: "string", description: "Title substring filter, case-insensitive" },
            limit: { type: "number", description: "Max sessions to return (default 20, max 100)" },
          },
          additionalProperties: false,
        },
        options: { namespace: "sessions", codemode: true },
        execute: async (rawInput: any) => {
          const input = (rawInput ?? {}) as Record<string, unknown>;
          const query = {
            dir: typeof input.dir === "string" ? input.dir : undefined,
            title: typeof input.title === "string" ? input.title : undefined,
            limit: typeof input.limit === "number" ? input.limit : undefined,
          };
          const result = await listSessions(ctx, options, query);
          const hints = loadNotebookHints(ctx, options);
          return { content: formatListResult(result, query, hints) };
        },
      });

      editor.add({
        name: "prompt",
        description:
          "Send a prompt into an EXISTING OpenCode session (does not create sessions). Target by explicit sessionID, " +
          "or by title (case-insensitive substring). Exact title wins when unique; single match wins automatically; " +
          "multiple matches return an error listing candidates unless pick (1-based index among title matches sorted " +
          "newest-updated first, same numbering as sessions_list) is given. The session is validated with ctx.session.get " +
          "before calling ctx.session.prompt. steer default true sends delivery:'steer' (like opencode run --session); " +
          "steer=false omits delivery and lets OpenCode use its normal default. On success records the target session " +
          "in the delegated-sessions registry (<notebookDir>/agent-sessions.json, option agentSessionsFile) so tg-agent " +
          "knows it is an agent-owned session. Unless notify=false, starts a background watcher for the target session " +
          "(polls ctx.session.get every ~20s): waits for busy then idle (or a new idle/outcome after prompt), and sends a " +
          "'[sessions] Делегированная сессия … завершила работу: outcome=…' prompt back into the calling session so it " +
          "can decide what to report; timeout (default 2h) sends a single 'не дождался завершения' notice. " +
          "One watcher per target (repeat prompt resets it); self-delegation is not watched. Returns immediately after enqueueing; " +
          "use sessions_status to inspect the target session.",
        input: {
          type: "object",
          properties: {
            sessionID: { type: "string", description: "Exact target session ID (takes precedence over title/pick)" },
            title: {
              type: "string",
              description: "Target session title or title substring (case-insensitive); exact unique match wins",
            },
            pick: {
              type: "number",
              description:
                "1-based index among sessions matching title (newest updated first, same numbering as sessions_list)",
            },
            text: { type: "string", description: "Prompt text to send into the target session" },
            steer: {
              type: "boolean",
              description:
                "true (default): delivery 'steer' (interject into a running session); false: omit delivery (OpenCode default)",
            },
            notify: {
              type: "boolean",
              description:
                "Notify the calling session when the delegated session finishes (default true; false disables/resets watcher for this target)",
            },
          },
          required: ["text"],
          additionalProperties: false,
        },
        options: { namespace: "sessions", codemode: true },
        execute: async (rawInput: any, context: any) => {
          const input = (rawInput ?? {}) as Record<string, any>;
          const result = await promptSession(ctx, options, input as any);
          const notifyEnabled = resolveWatcherOptions(options).notifyOnComplete && input.notify !== false;
          const callerID = oneLine(context?.sessionID);
          const targetID = oneLine(result.session.id);
          let watchLine = "";
          if (notifyEnabled && callerID && targetID && callerID !== targetID && watcher) {
            const rec = watcher.schedule({
              targetID,
              initiatorID: callerID,
              title: result.session.title,
              baseline: {
                busy: result.session.busy,
                idle: result.session.idle,
                updated: result.session.updated,
                outcome: result.session.outcome,
                archived: result.session.archived,
              },
            });
            if (rec) watchLine = "\nwatch: scheduled";
          } else if (watcher && (!notifyEnabled || callerID === targetID)) {
            watcher.cancel(targetID);
          }
          return { content: formatPromptResult(result) + watchLine };
        },
      });

      editor.add({
        name: "status",
        description:
          "Show one OpenCode session's state via ctx.session.get: title, directory, created/updated, busy/idle/archived " +
          "activity derived from time.busy/time.idle/outcome, parent, agent, model, cost, plus notebook role/note if set.",
        input: {
          type: "object",
          properties: {
            sessionID: { type: "string", description: "Session ID to inspect" },
          },
          required: ["sessionID"],
          additionalProperties: false,
        },
        options: { namespace: "sessions", codemode: true },
        execute: async (rawInput: any) => {
          const result = await getSessionStatus(ctx, (rawInput ?? {}) as any);
          const hints = loadNotebookHints(ctx, options);
          return { content: formatStatusResult(result, hints.get(result.summary.id)) };
        },
      });

      editor.add({
        name: "notebook",
        description:
          "Project/session notebook ('who is doing what'). Registry of project directories (default: immediate " +
          "subdirectories of ~/Workplace, configurable with plugin options projectRoots/roots or env OPENCODE_SESSIONS_ROOTS) " +
          "with their OpenCode sessions, activity/status (busy/idle/archived from DB session_v2 or session.get) and manual " +
          "role/note per session plus project description. Persisted inside the project at " +
          "<project>/<notebookDir>/sessions-notebook.json (default .tools) with generated sessions-notebook.md. " +
          "Actions: show (default, read-only render), refresh (scan roots + refresh sessions from DB/API, merge preserving " +
          "manual notes, save JSON+MD), set_session (set role and/or note for a session by sessionID or title/+pick; " +
          "empty string clears), set_project (set project description; empty string clears).",
        input: {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: [...NOTEBOOK_ACTIONS],
              description: "show (default) | refresh | set_session | set_project",
            },
            project: { type: "string", description: "Project name, path, or substring for set_project" },
            sessionID: { type: "string", description: "Exact session ID for set_session" },
            title: { type: "string", description: "Session title/substring for set_session (alternative to sessionID)" },
            pick: { type: "number", description: "1-based index among title matches for set_session" },
            role: { type: "string", description: "Short role/label for the session (set_session; empty string clears)" },
            note: {
              type: "string",
              description: "Free-form 'who is doing what' note (set_session); alias for description in set_project",
            },
            description: { type: "string", description: "Project description (set_project; empty string clears)" },
          },
          additionalProperties: false,
        },
        options: { namespace: "sessions", codemode: true },
        execute: async (rawInput: any) => {
          const input = (rawInput ?? {}) as Record<string, any>;
          const action = parseNotebookAction(input.action);
          switch (action) {
            case "show": {
              const res = showNotebook(ctx, options);
              const header = res.exists
                ? `notebook: ${res.paths.jsonPath}\nmarkdown: ${res.paths.mdPath}`
                : `notebook: ${res.paths.jsonPath} (not created yet; run sessions_notebook({action: "refresh"}))`;
              return { content: `${header}\n\n${res.markdown}` };
            }
            case "refresh": {
              const res = await refreshNotebook(ctx, options);
              return {
                content: `${formatNotebookHeader(res.paths, res.data)}\nroots: ${res.roots.join(", ") || "-"}; scanned projects: ${res.projectsFound}\n\n${renderNotebookMarkdown(res.data)}`,
              };
            }
            case "set_session": {
              const res = await setSessionNote(ctx, options, {
                sessionID: input.sessionID,
                title: input.title,
                pick: input.pick,
                role: input.role,
                note: input.note,
              });
              return {
                content: `${formatNotebookHeader(res.paths, res.data)}\nsession: ${res.session.id} ${oneLine(res.session.title) || "(untitled)"}\n\n${renderNotebookMarkdown(res.data)}`,
              };
            }
            case "set_project": {
              const res = setProjectNote(ctx, options, {
                project: input.project,
                description: input.description,
                note: input.note,
              });
              return {
                content: `${formatNotebookHeader(res.paths, res.data)}\nproject: ${res.project.name} ${res.project.path}\n\n${renderNotebookMarkdown(res.data)}`,
              };
            }
          }
        },
      });
    });

    return async () => {
      watcher?.dispose();
      await tools.dispose().catch(() => undefined);
    };
  },
});
