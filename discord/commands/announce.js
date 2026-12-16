/**
 * @file Announce command
 * @description Send message in loot channels
 */

const {
  SlashCommandBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  LabelBuilder,
} = require("discord.js");

const logger = require("../../logger.js").child({
  module: "discord/commands/announce",
});

const { app: appEnv } = require("../../environment.js");

module.exports = {
  data: new SlashCommandBuilder()
    .setName("announce")
    .setDescription("Сделать анонс"),

  /**
   * @param {import('discord.js').CommandInteraction} interaction
   */
  async execute(interaction) {
    const guild_name = interaction.guild?.name ?? "USER";
    const guild_id = interaction.guild?.id ?? interaction.user.id;
    const user_tag = interaction.user.tag;

    logger.info(
      `[${guild_name} (${guild_id})] [${user_tag}] Using command: /announce`,
    );

    if (interaction.user.id !== appEnv.developerId) {
      return interaction.reply({
        content: "У вас нет доступа к этой команде.",
        ephemeral: true,
      });
    }

    const messageInput = new TextInputBuilder()
      .setCustomId("message")
      .setStyle(TextInputStyle.Paragraph)
      .setPlaceholder("Введите текст анонса...")
      .setRequired(true)
      .setMaxLength(2000);

    const modal = new ModalBuilder()
      .setCustomId("announce_modal")
      .setTitle("Создание анонса")
      .addLabelComponents(
        new LabelBuilder()
          .setLabel("Текст сообщения")
          .setDescription("Поддерживается Discord Markdown")
          .setTextInputComponent(messageInput),
      );

    await interaction.showModal(modal);
  },
};
