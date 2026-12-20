'use strict';

module.exports = async function viewstatusCommand({ sock, reply, viewActiveStatuses, fb, DIV }) {
    const count = await viewActiveStatuses(sock);
    return reply(`👁️ *${fb('VIEW STATUS')}*
${DIV}
Read receipts sent for *${count}* active status update(s).`);
};
