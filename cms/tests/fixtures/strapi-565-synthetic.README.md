# Synthetic Strapi 5.65.0 database

`strapi-565-synthetic.sqlite.gz` was generated from `strapi-5512-synthetic.sqlite.gz` by the real `productionLifecycle` at application revision `9d586badf07bf34266cf1546a1c057a18e165dc4`, with the exact installed `@strapi/strapi` 5.65.0 package, Node 22.23.5, SQLite, and `IKPK_MIGRATION_CLOSED_LOAD=true`. The source and output were private temporary copies under the workspace; no staging or production data was used.

The source contains only the synthetic document and version described in the 5.51.2 fixture README. The generated database has 86 tables and zero rows in `admin_users`, `admin_users_roles_lnk`, and `strapi_api_tokens_admin_user_owner_lnk`. The checked-in compressed fixture has SHA-256 `4cf6d1a5fa3e82eaea2bd50649c09815ddc75d45fd7b7d0fddbcca064eb04ef1` and was written with `gzip -n -9`.

The 5.68.0 migration integration test consumes this database as a synthetic 5.65.0 source. It checks the installed package version before constructing Strapi, runs the actual 5.68.0 `productionLifecycle`, and repeats from the resulting synthetic 5.68.0 candidate.
