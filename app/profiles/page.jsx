import ProfilePicker from "../components/ProfilePicker";

export const dynamic = "force-dynamic";

export default async function ProfilesPage({ searchParams }) {
  const params = await searchParams;
  const next = typeof params?.next === "string" && params.next.startsWith("/") && !params.next.startsWith("//")
    ? params.next
    : "/";
  return <ProfilePicker next={next} />;
}
