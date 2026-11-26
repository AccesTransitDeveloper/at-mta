import "express-session";

declare module "express-session" {
  interface SessionData {
    authenticated?: boolean;
    role?: "administrator" | "financial_manager" | "dispatcher";
  }
}