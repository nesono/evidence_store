-- Software changes during a campaign: the execution holds the current branch and
-- deployed revision, this table the history of what was replaced, when and by whom.
CREATE TABLE campaign_execution_context (
    execution_id UUID NOT NULL REFERENCES campaign_execution(id) ON DELETE CASCADE,
    revision BIGINT NOT NULL,
    branch TEXT NOT NULL CHECK (length(btrim(branch)) > 0),
    rcs_ref TEXT NOT NULL CHECK (length(btrim(rcs_ref)) > 0),
    previous_branch TEXT NOT NULL,
    previous_rcs_ref TEXT NOT NULL,
    actor TEXT NOT NULL,
    changed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (execution_id, revision)
);
