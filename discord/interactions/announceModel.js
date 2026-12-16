/**
 * @file Announce modal interaction handler
 * @description Handles announcement submission and sends messages to loot channels
 */

const { MessageFlags } = require("discord.js");

const { app: appEnv } = require("../../environment.js");
const { getLootSettings } = require("../../db/database.js");

const logger = require("../../logger.js").child({
  module: "discord/interactions/announceModal",
});

const ANNOUNCE_MODAL_ID = "announce_modal";

function isAnnounceModalInteraction(interaction) {
  return (
    interaction.isModalSubmit() && interaction.customId === ANNOUNCE_MODAL_ID
  );
}

async function handleAnnounceModalInteraction(interaction) {
  if (!isAnnounceModalInteraction(interaction)) {
    return false;
  }

  if (interaction.user.id !== appEnv.developerId) {
    await interaction.reply({
      content: "У вас нет доступа к этой операции.",
      flags: MessageFlags.Ephemeral,
    });
    return true;
  }

  try {
    const msg = interaction.fields.getTextInputValue("message");

    await interaction.deferReply({
      flags: MessageFlags.Ephemeral,
    });

    const lootSettings = await getLootSettings();

    let success = 0;
    let failed = 0;

    for (const loot of lootSettings) {
      try {
        const channel = await interaction.client.channels.fetch(
          loot.channel_id,
        );

        if (!channel?.isTextBased() || !channel.isSendable()) {
          failed++;
          continue;
        }

        await channel.send({ content: msg });
        success++;
      } catch (error) {
        failed++;

        logger.error(
          { err: error, channel_id: loot.channel_id },
          "Failed to send announcement",
        );
      }
    }

    logger.info(
      {
        user_id: interaction.user.id,
        total: lootSettings.length,
        success,
        failed,
      },
      "Announcement completed",
    );

    await interaction.editReply({
      content:
        `**Анонс отправлен!**\n` +
        `Успешно: ${success}\n` +
        `Ошибок: ${failed}`,
    });

    return true;
  } catch (error) {
    logger.error(
      { err: error, user_id: interaction.user.id },
      "Announcement failed:",
    );

    const response = {
      content: "Произошла ошибка при отправке анонса.",
    };

    if (interaction.deferred || interaction.replied) {
      await interaction.editReply(response);
    } else {
      await interaction.reply({
        ...response,
        flags: MessageFlags.Ephemeral,
      });
    }

    return true;
  }
}

const announceModalInteractionHandler = {
  name: "announceModal",
  canHandle: isAnnounceModalInteraction,
  handle: handleAnnounceModalInteraction,
};

module.exports = {
  handleAnnounceModalInteraction,
  isAnnounceModalInteraction,
  announceModalInteractionHandler,
};
