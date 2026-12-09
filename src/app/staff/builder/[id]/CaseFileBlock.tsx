// Shows the shared case a question follows (Batch 46) and the new
// information its stage adds. The first question of a case shows the case
// text; later ones show only their update, with the case one click away.

export type CaseFileRow = { id: string; title: string; body: string };

export function CaseFileBlock({
  caseFile,
  update,
  stage,
  first,
  editAction,
  locked = false,
}: {
  caseFile: CaseFileRow;
  update: string | null | undefined;
  stage: number;
  first: boolean;
  editAction?: (formData: FormData) => Promise<void>;
  locked?: boolean;
}) {
  const body = (
    <>
      {caseFile.title && <p className="font-semibold text-foreground mb-1">{caseFile.title}</p>}
      <p className="whitespace-pre-line text-foreground">{caseFile.body}</p>
    </>
  );
  return (
    <div className="mb-2 rounded-lg bg-surface-sunken px-3 py-2 text-sm">
      <p className="text-xs font-semibold text-muted mb-1">
        Shared case · stage {stage}
      </p>
      {first ? body : (
        <details>
          <summary className="cursor-pointer text-xs text-muted">Show the case</summary>
          <div className="mt-1">{body}</div>
        </details>
      )}
      {update && (
        <p className="mt-2 text-foreground">
          <span className="font-semibold">New information: </span>
          {update}
        </p>
      )}
      {first && editAction && !locked && (
        <details className="mt-2">
          <summary className="cursor-pointer text-xs font-semibold text-accent-dark">Edit the case</summary>
          <form action={editAction} className="mt-2 space-y-2">
            <input
              name="case_title"
              defaultValue={caseFile.title}
              maxLength={200}
              className="w-full bg-surface border border-line-control rounded-lg px-3 py-1.5 text-sm"
              aria-label="Case title"
            />
            <textarea
              name="case_body"
              defaultValue={caseFile.body}
              rows={6}
              maxLength={6000}
              required
              className="w-full bg-surface border border-line-control rounded-lg px-3 py-1.5 text-sm"
              aria-label="Case text"
            />
            <button className="text-xs font-semibold text-accent-dark hover:underline">Save the case</button>
          </form>
        </details>
      )}
    </div>
  );
}
