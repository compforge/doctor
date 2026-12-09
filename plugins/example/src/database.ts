import { mysqlDataSource, type ServiceDatabaseDataSource } from "@compforge/doctor-plugin";

/** The example deployment hosts its worker database in the workload namespace. */
export const workerDatabase: ServiceDatabaseDataSource = {
  id: "primary-database", kind: "db", backend: "mysql",
  source: mysqlDataSource("example-worker-database", async context => {
    const identity = context.infra.databaseIdentity;
    if (!identity) throw new Error("The example worker requires profile.db credentials");
    return { host: `example-mysql.${context.target.namespace}.svc`, port: 3306, database: "worker", ...identity };
  }),
};
