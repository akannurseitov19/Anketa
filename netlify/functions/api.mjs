// Серверная функция Netlify: обрабатывает все запросы /api/*
import { getStore } from "@netlify/blobs";
import { handle } from "../../lib/core.mjs";

export default async (req) => {
  const store = getStore({ name: "anketa", consistency: "strong" });
  return handle(req, { store, env: { ADMIN_PASSWORD: Netlify.env.get("ADMIN_PASSWORD") } });
};

export const config = { path: "/api/*" };
