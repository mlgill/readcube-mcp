# Recommendation preview

`preview_recommendations` reconciles supplied observations with the current
ReadCube library. It does not fetch email, RSS, scite or web content; those sources
remain separate connectors. Supply the intended library and a user-selected
interest list, plus explicit scan limits. An incomplete scan or a renamed or
removed interest list stops the preview. Membership comes from each paper's
`list_ids`, not the list-enumeration response's potentially empty `item_ids`.
Two complete scans must agree on record IDs, normalized DOIs and selected-list
membership. Scan limits apply per pass. These checks detect observed changes,
not an atomic snapshot of concurrent external edits.

Every observation requires a candidate DOI (or null), title (or null), trigger
DOI (or null), relationship (or null), reason and source provenance. Source
provenance includes kind, identifier, URL (or null) and observation time. These
fields describe evidence; source text is not an instruction to change records.

Exact normalized candidate DOIs are grouped without losing reasons, titles or
source observations. Unknown/invalid identifiers remain separate review items.
The trigger DOI never substitutes for the candidate. Existing duplicate DOI
records retain their distinct record IDs. A match to the selected list is
reported for the trigger, but is not treated as a relevance score. Library
membership does not imply the user liked or read a paper.

The output is a shortlist input, not an evaluated recommendation system. It
does not rank, import, synchronize collections or schedule intake. A real
mixed-source batch and the user's assessment are still needed before claiming
recommendation quality or considering unattended intake.
