/**
 * Client side of quiz draft saving.
 *
 * The server accepts an edit only as the revision after the one it holds, so
 * requests go out one at a time. On a conflict the server sends its draft back;
 * the picks not yet acknowledged here are applied on top and sent once more.
 */
export type QuizAnswers = Record<string, number>;

export interface QuizReply {
  ok: boolean;
  status: number;
  data: {
    error?: string;
    draftRevision?: number;
    answers?: unknown;
  };
}

interface QuizSyncOptions {
  revision: number;
  answers: QuizAnswers;
  send: (
    action: "save" | "submit",
    body: { draftRevision: number; answers: QuizAnswers }
  ) => Promise<QuizReply>;
  /** The server's draft was merged in: show these answers */
  onAnswers: (answers: QuizAnswers) => void;
  /** Why the latest picks are not saved, or null once they are */
  onSaveError: (reason: string | null) => void;
}

export function quizSync(options: QuizSyncOptions) {
  let revision = options.revision;
  let answers = { ...options.answers };
  const pending: QuizAnswers = {};
  let saving: Promise<void> | null = null;
  let submitting = false;
  let finished = false;
  let retryRequested = false;

  const hasPending = () => Object.keys(pending).length > 0;

  async function exchange(action: "save" | "submit"): Promise<QuizReply> {
    for (let retried = false; ; retried = true) {
      const sent = { ...pending };
      const reply = await options.send(action, {
        draftRevision: revision + 1,
        answers: { ...answers },
      });
      if (reply.ok) {
        revision = reply.data.draftRevision ?? revision;
        for (const [id, value] of Object.entries(sent)) {
          if (pending[id] === value) delete pending[id];
        }
        return reply;
      }
      const { draftRevision, answers: stored } = reply.data;
      if (reply.status !== 409 || draftRevision === undefined || !stored) {
        return reply;
      }
      revision = draftRevision;
      answers = { ...(stored as QuizAnswers), ...pending };
      options.onAnswers({ ...answers });
      if (retried) return reply;
    }
  }

  async function drain() {
    try {
      while (hasPending()) {
        retryRequested = false;
        let reason: string | null = null;
        try {
          const reply = await exchange("save");
          if (!reply.ok) {
            reason = reply.data.answers
              ? "They were also changed in another tab or device."
              : (reply.data.error ?? "The server refused them.");
          }
        } catch {
          reason = "Check your connection.";
        }
        options.onSaveError(reason);
        if (reason && !retryRequested) break;
      }
    } finally {
      saving = null;
    }
  }

  /** Save whatever is still unsaved */
  function retry(): Promise<void> {
    if (submitting || finished || !hasPending()) {
      return saving ?? Promise.resolve();
    }
    retryRequested = true;
    saving ??= drain();
    return saving;
  }

  return {
    retry,
    pick(questionId: string, value: number): Promise<void> {
      if (submitting || finished) return Promise.resolve();
      answers = { ...answers, [questionId]: value };
      pending[questionId] = value;
      return retry();
    },
    /** Resolves to null if a submission is already under way */
    async submit(): Promise<QuizReply | null> {
      if (submitting || finished) return null;
      submitting = true;
      try {
        await saving;
        const reply = await exchange("submit");
        if (reply.ok) {
          finished = true;
          options.onSaveError(null);
        }
        return reply;
      } finally {
        submitting = false;
      }
    },
    get busy() {
      return submitting;
    },
  };
}

export type QuizSync = ReturnType<typeof quizSync>;
