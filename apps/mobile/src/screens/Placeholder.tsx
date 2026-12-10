import { Screen, Txt } from "../ui/components";

export default function Placeholder({ title }: { title: string }) {
  return (
    <Screen title={title}>
      <Txt sub>Coming up in this milestone.</Txt>
    </Screen>
  );
}
