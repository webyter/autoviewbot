'use strict';
module.exports = async function menuCommand({ reply, menu }) {
    await reply(menu());
};
