import type { RequestHandler } from "express";
import jwt from "jsonwebtoken";
import { config } from "../config.js";
import { HttpError } from "./http.js";
import { db } from "../database/connection.js";
import { auditRequest } from "../features/audit-log/activity.js";
import { authenticateCustomer } from "../features/customer-auth/session.js";

export type Role = "ADMIN" | "AGENT" | "DELIVERY";
export interface SessionUser {
  id: number;
  email: string;
  fullName: string;
  role: Role;
  tokenVersion?: number;
  expiresAt?: number;
}

declare global {
  namespace Express {
    interface Request {
      user?: SessionUser;
    }
  }
}

export const signToken = (user: SessionUser) =>
  jwt.sign(user, config.JWT_SECRET, {
    expiresIn: config.JWT_EXPIRES_IN as NonNullable<
      jwt.SignOptions["expiresIn"]
    >,
  });

export const authenticate: RequestHandler = async (req, res, next) => {
  const token = req.headers.authorization?.replace(/^Bearer\s+/i, "");
  if (!token) return next(new HttpError(401, "Authentication required"));
  try {
    const claims = jwt.verify(token, config.JWT_SECRET, {
      algorithms: ["HS256"],
    }) as jwt.JwtPayload & { id: number; role: string; tokenVersion?: number };
    if (!["ADMIN", "AGENT", "DELIVERY"].includes(claims.role)) {
      const denied = new HttpError(403, "Staff access required");
      if (claims.role === "CUSTOMER") {
        // Verify the customer session before attributing the denial to an account.
        return authenticateCustomer(req, res, () => next(denied));
      }
      return next(denied);
    }
    const [rows] = await db.query<any[]>(
      "SELECT id,email,full_name,role,token_version tokenVersion FROM users WHERE id=? AND active=TRUE AND role=?",
      [claims.id, claims.role],
    );
    if (!rows[0]) return next(new HttpError(401, "Staff account is inactive"));
    if (Number(rows[0].tokenVersion) !== (claims.tokenVersion ?? 0))
      return next(new HttpError(401, "Staff session expired. Sign in again."));
    req.user = {
      id: rows[0].id,
      email: rows[0].email,
      fullName: rows[0].full_name,
      role: rows[0].role,
      tokenVersion: Number(rows[0].tokenVersion),
      expiresAt: typeof claims.exp === "number" ? claims.exp * 1000 : Date.now(),
    };
    auditRequest(req, res, req.user);
    next();
  } catch {
    next(new HttpError(401, "Invalid or expired token"));
  }
};

export const authorize =
  (...roles: Role[]): RequestHandler =>
  (req, _res, next) => {
    if (!req.user || !roles.includes(req.user.role))
      return next(new HttpError(403, "Insufficient permission"));
    next();
  };
