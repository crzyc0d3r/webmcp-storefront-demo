// Print the tool list the shim exposes for site/index.html as JSON (used by the Python cross-check test).
import { loadSite } from "./load_site.mjs";

const { window } = await loadSite();
const tools = window.document.modelContext.listTools().map(({ name, description, inputSchema, source }) => ({
  name, description, inputSchema, source,
}));
process.stdout.write(JSON.stringify(tools));
window.close();
