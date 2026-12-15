// Install the in-memory bridge before any component loads preferences or starts listeners.
import "./tauri.js";
import "../src/app.css";
import { mount } from "svelte";
import { followLook } from "@lib/prefs.svelte";
import Preview from "./Preview.svelte";

followLook(true);
mount(Preview, { target: document.getElementById("app") });
