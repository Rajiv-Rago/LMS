type Send = (
  current: () => boolean,
  revision: number,
  resync: (stored: number) => number | undefined
) => Promise<void>;

export function quizQueue(latest = 0) {
  let pending = Promise.resolve();
  return (action: "save" | "submit" | "expire", send: Send) => {
    const dispatch = () => {
      let revision = ++latest;
      let retried = false;
      const current = () => revision === latest;
      return send(current, revision, (stored) => {
        if (
          action !== "save" ||
          !current() ||
          retried ||
          !Number.isSafeInteger(stored) ||
          stored < revision
        ) {
          return;
        }
        retried = true;
        latest = stored + 1;
        revision = latest;
        return revision;
      });
    };
    if (action === "expire") return pending.catch(() => undefined).then(dispatch);
    if (action === "submit") return dispatch();
    pending = dispatch();
    return pending;
  };
}
