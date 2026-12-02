import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Load the Azure SQL driver with Node's own require instead of bundling it.
  // Bundling creates a second copy of mssql's type objects, and mssql matches
  // types by identity, so typed parameters (sql.VarChar, sql.Int) fail with
  // "type.validate is not a function". (pg and bcrypt are external by default.)
  serverExternalPackages: ['mssql'],
};

export default nextConfig;

