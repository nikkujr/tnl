import type { RequestHandler } from "express";
import jwt from "jsonwebtoken";
import { authenticateCustomer } from "../features/customer-auth/session.js";
import { authenticate } from "./auth.js";

export const authenticateSession: RequestHandler = (req, res, next) => {
  // Decoding selects the validator. Identity comes from the verified session.
  const token = req.headers.authorization?.replace(/^Bearer\s+/i, "");
  const claims = token ? jwt.decode(token) : null;
  return typeof claims === "object" && claims?.role === "CUSTOMER"
    ? authenticateCustomer(req, res, next)
    : authenticate(req, res, next);
};

export const identifySession: RequestHandler = (req, res, next) => {
  if (!req.headers.authorization) return next();
  return authenticateSession(req, res, () => next());
};
