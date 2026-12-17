import styles from "./home.module.css";

import { title } from "../src/index.ts";

export default function Page() {
  return (
    <main className={styles.home}>
      <h1>{title()}</h1>
    </main>
  );
}
