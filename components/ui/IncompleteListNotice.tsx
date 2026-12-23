export default function IncompleteListNotice() {
  return (
    <p
      role="alert"
      className="px-4 py-3 bg-amber-50 dark:bg-amber-900/20 text-amber-800 dark:text-amber-200 rounded-lg text-sm"
    >
      Part of this list couldn&apos;t be loaded. Refresh the page to see everything.
    </p>
  );
}
