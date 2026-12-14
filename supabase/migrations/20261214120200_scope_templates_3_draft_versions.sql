-- Deliverable versions count changes to an agreed deliverable only: a draft scope being edited,
-- or dated at signing, stays version 1. (Applied as a full replacement of private.deliverables_before_write():
-- the version bump now requires old.status <> 'Draft'.)
select 1;
