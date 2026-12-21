-- Private storage for bank PDFs, settlements and exports.
--
-- The bucket is private: there is no public URL for any object. Files are read
-- through short-lived signed URLs created server-side for an active ZEMA user.
-- Supabase Storage encrypts objects at rest.

insert into storage.buckets (id, name, public, file_size_limit)
values ('documents', 'documents', false, 52428800)
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit;

create policy zema_documents_select on storage.objects for select to authenticated
  using (bucket_id = 'documents' and (select public.is_zema_user()));

create policy zema_documents_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'documents' and (select public.is_zema_user()));

create policy zema_documents_update on storage.objects for update to authenticated
  using (bucket_id = 'documents' and (select public.is_zema_user()))
  with check (bucket_id = 'documents' and (select public.is_zema_user()));

-- Deleting source documents is a principal-only action.
create policy zema_documents_delete on storage.objects for delete to authenticated
  using (bucket_id = 'documents' and (select public.is_zema_principal()));
