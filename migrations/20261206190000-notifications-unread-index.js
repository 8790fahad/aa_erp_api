"use strict";

async function indexNames(queryInterface, table) {
  const [rows] = await queryInterface.sequelize.query(
    `SHOW INDEX FROM \`${table}\``,
  );
  return new Set((rows || []).map((r) => String(r.Key_name || "")));
}

async function addIndex(queryInterface, table, name, columns) {
  const names = await indexNames(queryInterface, table);
  if (names.has(name)) return;
  await queryInterface.sequelize.query(
    `ALTER TABLE \`${table}\` ADD INDEX \`${name}\` (${columns})`,
  );
}

module.exports = {
  async up(queryInterface) {
    await addIndex(
      queryInterface,
      "notifications",
      "idx_notifications_facility_user_read",
      "facility_id, user_id, read_at",
    );
  },

  async down(queryInterface) {
    const names = await indexNames(queryInterface, "notifications");
    if (!names.has("idx_notifications_facility_user_read")) return;
    await queryInterface.sequelize.query(
      `ALTER TABLE \`notifications\` DROP INDEX \`idx_notifications_facility_user_read\``,
    );
  },
};
