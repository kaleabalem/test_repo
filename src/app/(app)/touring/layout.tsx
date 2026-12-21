import { TouringNav } from "./_components/touring-nav";
import { loadTouringScope } from "./_lib/scope";

/** Shared frame for the music and touring pages: the sub-navigation, shown only when the modules are on. */
export default async function TouringLayout({ children }: { children: React.ReactNode }) {
  const { enabled } = await loadTouringScope();
  return (
    <>
      {enabled ? <TouringNav /> : null}
      {children}
    </>
  );
}
