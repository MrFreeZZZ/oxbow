// Install the in-memory bridge before any component loads preferences or starts listeners.
import "./tauri.js";
import "../src/app.css";
import { mount } from "svelte";
import { applyFileListVariables } from "@lib/fileListSettings";
import { followLook } from "@lib/prefs.svelte";
import Preview from "./Preview.svelte";
import { installTooltips } from "@lib/tooltip";

installTooltips();
applyFileListVariables();
followLook(true);
mount(Preview, { target: document.getElementById("app") });
