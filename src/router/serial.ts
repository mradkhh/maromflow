/** Runs one piece of work at a time, in the order asked: for what is not safe side by side. */
export function serial() {
  let last: Promise<unknown> = Promise.resolve();
  return <T>(work: () => Promise<T>): Promise<T> => {
    const next = last.then(work);
    // One that failed holds up none.
    last = next.catch(() => {});
    return next;
  };
}
