-- Call rag_fts_config() with a TEXT argument from the tsvector trigger (014). `language` is a
-- VARCHAR column, so a function rag_fts_config(varchar) that another role created would match the
-- uncast call exactly and run instead of the library's (text) version, as the role that writes.
-- Only the cast is new: the stored tsvectors stay valid, so there is no backfill.
CREATE OR REPLACE FUNCTION rag_documents_tsvector_trigger() RETURNS trigger AS $$
BEGIN
  NEW.content_tsvector := to_tsvector(
    rag_fts_config(NEW.language::text),
    COALESCE(NEW.content_normalized, NEW.content)
  );
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
