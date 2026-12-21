-- Files in transit.
--
-- In sign-in mode the browser sends an upload straight to the private bucket at
-- incoming/<user id>/<random id>/<file name>. The app then reads it, runs every
-- vault check, stores its own copy under the entity, and removes the staged copy.
--
-- Deleting source documents stays principal-only (zema_documents_delete). This
-- policy lets any ZEMA user remove only the staged copies in their own folder,
-- which are never source records.

create policy zema_documents_delete_own_staged on storage.objects for delete to authenticated
  using (
    bucket_id = 'documents'
    and (select public.is_zema_user())
    and (storage.foldername(name))[1] = 'incoming'
    and (storage.foldername(name))[2] = (select auth.uid())::text
  );
