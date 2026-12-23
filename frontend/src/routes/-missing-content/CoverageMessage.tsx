import { AlertTriangle, Check } from "lucide-react";
import type { Coverage } from "../../../../shared/missingIncidents.ts";

export function CoverageMessage({ coverage, library }: { coverage: Coverage; library?: string }) {
  const subject = library ? library + " library" : coverage.label + " queue";
  const diagnostic = coverage.seriesDiagnostic;
  return (
    <>
      {coverage.complete
        ? <Check aria-hidden="true" className="text-success" />
        : <AlertTriangle aria-hidden="true" />}
      <div>
        <strong>{subject} check {coverage.complete ? "complete" : "incomplete"}</strong>
        {!coverage.complete && (diagnostic
          ? (
            <div className="missing-series-diagnostic">
              {diagnostic.subject && <strong>{diagnostic.subject}</strong>}
              <p>{diagnostic.message}</p>
              <small>{[coverage.label, diagnostic.identifiers].filter(Boolean).join(" · ")}</small>
              {diagnostic.retained && <p>Earlier findings retained.</p>}
            </div>
          )
          : <p>{library ? coverage.label + " · " : ""}{coverage.reason}</p>)}
      </div>
    </>
  );
}
