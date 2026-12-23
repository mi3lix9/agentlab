-- the connectors' sign-ins are the connectors' own, no longer the watches': the same rows under the connectors' table
ALTER TABLE `watch_signins` RENAME TO `connector_signins`;
